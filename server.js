const http = require("node:http");
const os = require("node:os");
const dns = require("node:dns/promises");
const mysql = require("mysql2/promise");

const HOST = "0.0.0.0";
const PORT = Number(process.env.PORT) || 8080;
const STARTED_AT = new Date();

function getDbConfig() {
  if (process.env.MYSQL_HOST || process.env.MYSQL_USER || process.env.MYSQL_DATABASE) {
    return {
      host: process.env.MYSQL_HOST || "mysql",
      port: Number(process.env.MYSQL_PORT) || 3306,
      database: process.env.MYSQL_DATABASE || "app",
      user: process.env.MYSQL_USER || "app",
      password: process.env.MYSQL_PASSWORD || "",
      connectTimeout: 5000,
    };
  }

  const uri = process.env.MYSQL_URL || process.env.DATABASE_URL;
  if (uri) {
    return { uri, connectTimeout: 5000 };
  }

  return null;
}

async function openDbConnection() {
  const cfg = getDbConfig();
  if (!cfg) {
    throw new Error("Variáveis de banco de dados (MYSQL_HOST / MYSQL_URL / DATABASE_URL) não definidas.");
  }
  return cfg.uri
    ? mysql.createConnection({ uri: cfg.uri, connectTimeout: cfg.connectTimeout })
    : mysql.createConnection(cfg);
}

async function ensureChecksTable(conn) {
  await conn.execute(`
    CREATE TABLE IF NOT EXISTS infra_checks (
      id INT AUTO_INCREMENT PRIMARY KEY,
      message VARCHAR(255) NOT NULL,
      pod VARCHAR(255) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

async function checkDatabase() {
  const started = Date.now();
  let conn;
  try {
    conn = await openDbConnection();
    const [infoRows] = await conn.query(
      "SELECT VERSION() AS version, DATABASE() AS db_name, CURRENT_USER() AS current_user_name, @@character_set_server AS charset_server, NOW() AS server_time"
    );
    await ensureChecksTable(conn);
    const [checks] = await conn.query(
      "SELECT id, message, pod, created_at FROM infra_checks ORDER BY id DESC LIMIT 10"
    );

    return {
      connected: true,
      latencyMs: Date.now() - started,
      info: infoRows[0],
      recentChecks: checks,
    };
  } catch (err) {
    return {
      connected: false,
      latencyMs: Date.now() - started,
      error: err.message || String(err),
      recentChecks: [],
    };
  } finally {
    if (conn) {
      await conn.end().catch(() => {});
    }
  }
}

async function insertDatabaseCheck(message) {
  let conn;
  try {
    conn = await openDbConnection();
    await ensureChecksTable(conn);
    const cleanMessage = String(message || "Teste de escrita OK").trim().slice(0, 255) || "Teste de escrita OK";
    const [result] = await conn.execute(
      "INSERT INTO infra_checks (message, pod) VALUES (?, ?)",
      [cleanMessage, os.hostname()]
    );
    // Mantém no máximo os últimos 100 registros para evitar enchimento do PVC
    await conn.execute(`
      DELETE FROM infra_checks
      WHERE id NOT IN (
        SELECT id FROM (
          SELECT id FROM infra_checks ORDER BY id DESC LIMIT 100
        ) AS recent
      )
    `);
    return { ok: true, id: result.insertId, message: cleanMessage, pod: os.hostname() };
  } finally {
    if (conn) {
      await conn.end().catch(() => {});
    }
  }
}

async function checkNetwork() {
  const results = {};

  // 1. CoreDNS interno (resolução do serviço mysql — sem expor o IP interno)
  const mysqlHost = process.env.MYSQL_HOST || "mysql";
  try {
    await dns.lookup(mysqlHost);
    results.internalDns = { ok: true, host: mysqlHost, resolved: true };
  } catch (err) {
    results.internalDns = { ok: false, host: mysqlHost, error: err.code || err.message };
  }

  // 2. Egress internet pública (permitido pela NetworkPolicy aluno-isolation)
  const started = Date.now();
  try {
    const res = await fetch("https://example.com", {
      method: "HEAD",
      signal: AbortSignal.timeout(4000),
    });
    results.publicEgress = {
      ok: res.ok,
      target: "https://example.com",
      status: res.status,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    results.publicEgress = {
      ok: false,
      target: "https://example.com",
      latencyMs: Date.now() - started,
      error: err.message || String(err),
    };
  }

  return results;
}

function getEnvironmentInfo(req) {
  const mem = process.memoryUsage();
  return {
    app: "portal-eventos (teste de infraestrutura)",
    hostname: os.hostname(),
    nodeVersion: process.version,
    platform: `${os.platform()} ${os.arch()}`,
    startedAt: STARTED_AT.toISOString(),
    now: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    memoryMb: {
      rss: Math.round(mem.rss / 1024 / 1024),
      heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
    },
    request: {
      host: req.headers.host || "",
      forwardedProto: req.headers["x-forwarded-proto"] || "",
      forwardedFor: req.headers["x-forwarded-for"] || "",
    },
    envVars: {
      PORT: String(PORT),
      MYSQL_HOST: process.env.MYSQL_HOST || "(não definida)",
      MYSQL_PORT: process.env.MYSQL_PORT || "(não definida)",
      MYSQL_DATABASE: process.env.MYSQL_DATABASE || "(não definida)",
      MYSQL_USER: process.env.MYSQL_USER || "(não definida)",
      MYSQL_PASSWORD: process.env.MYSQL_PASSWORD ? "definida (oculta)" : "(não definida)",
      MYSQL_URL: process.env.MYSQL_URL ? "definida (oculta)" : "(não definida)",
      DATABASE_URL: process.env.DATABASE_URL ? "definida (oculta)" : "(não definida)",
    },
  };
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readRequestBody(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload muito grande"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function renderHtml(envInfo, dbStatus) {
  const dbBadge = dbStatus.connected
    ? `<span class="badge ok">Conectado (${dbStatus.latencyMs} ms)</span>`
    : `<span class="badge err">Sem conexão</span>`;

  const envRows = Object.entries(envInfo.envVars)
    .map(
      ([k, v]) =>
        `<tr><td><code>${escapeHtml(k)}</code></td><td>${escapeHtml(v)}</td></tr>`
    )
    .join("");

  const dbDetails = dbStatus.connected
    ? `
      <dl class="grid">
        <div><dt>Versão MySQL</dt><dd>${escapeHtml(dbStatus.info.version)}</dd></div>
        <div><dt>Banco / Charset</dt><dd>${escapeHtml(dbStatus.info.db_name)} (${escapeHtml(dbStatus.info.charset_server || "-")})</dd></div>
        <div><dt>Usuário</dt><dd>${escapeHtml(dbStatus.info.current_user_name)}</dd></div>
        <div><dt>Hora no banco</dt><dd>${escapeHtml(dbStatus.info.server_time)}</dd></div>
      </dl>
    `
    : `<p class="error-box"><strong>Erro:</strong> ${escapeHtml(dbStatus.error)}</p>`;

  const checkRows = dbStatus.recentChecks.length
    ? dbStatus.recentChecks
        .map(
          (row) => `
            <tr>
              <td>#${escapeHtml(row.id)}</td>
              <td>${escapeHtml(row.message)}</td>
              <td><code>${escapeHtml(row.pod)}</code></td>
              <td>${escapeHtml(row.created_at)}</td>
            </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="muted">Nenhum registro gravado ainda.</td></tr>`;

  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Portal Eventos — Teste de Infraestrutura</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0f172a;
      --card: #1e293b;
      --border: #334155;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --ok-bg: #14532d;
      --ok-fg: #86efac;
      --err-bg: #7f1d1d;
      --err-fg: #fca5a5;
      --accent: #38bdf8;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f8fafc;
        --card: #ffffff;
        --border: #e2e8f0;
        --text: #0f172a;
        --muted: #64748b;
        --ok-bg: #dcfce7;
        --ok-fg: #166534;
        --err-bg: #fee2e2;
        --err-fg: #991b1b;
        --accent: #0284c7;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    main {
      max-width: 900px;
      margin: 0 auto;
      padding: 24px 16px 48px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 20px;
    }
    h1 { margin: 0; font-size: 1.5rem; }
    h2 { margin: 0 0 12px; font-size: 1.1rem; display: flex; align-items: center; gap: 10px; }
    .subtitle { margin: 4px 0 0; color: var(--muted); font-size: 0.9rem; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px;
      margin-bottom: 16px;
    }
    .badge {
      display: inline-block;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 0.8rem;
      font-weight: 600;
    }
    .badge.ok { background: var(--ok-bg); color: var(--ok-fg); }
    .badge.err { background: var(--err-bg); color: var(--err-fg); }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 12px;
      margin: 0;
    }
    dt { font-size: 0.75rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
    dd { margin: 2px 0 0; font-weight: 600; word-break: break-word; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.86em; }
    .muted { color: var(--muted); }
    .error-box {
      background: var(--err-bg);
      color: var(--err-fg);
      padding: 10px 12px;
      border-radius: 8px;
      margin: 8px 0 0;
    }
    form {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin: 14px 0;
    }
    input[type="text"] {
      flex: 1 1 240px;
      padding: 8px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 0.95rem;
    }
    button, a.btn {
      padding: 8px 14px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--accent);
      color: #fff;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      font-size: 0.9rem;
    }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .links { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 8px; font-size: 0.85rem; }
    .links a { color: var(--accent); }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <h1>Portal Eventos — Teste de Infraestrutura</h1>
        <p class="subtitle">DACOM / UTFPR-CM · Kubernetes + HTTPS + MySQL 8.4</p>
      </div>
      <span class="badge ok">Aplicação Online</span>
    </header>

    <section class="card">
      <h2>Container &amp; Rede</h2>
      <dl class="grid">
        <div><dt>Pod / Hostname</dt><dd><code>${escapeHtml(envInfo.hostname)}</code></dd></div>
        <div><dt>Host recebido</dt><dd>${escapeHtml(envInfo.request.host || "-")}</dd></div>
        <div><dt>Protocolo (Ingress)</dt><dd>${escapeHtml(envInfo.request.forwardedProto || "http direto")}</dd></div>
        <div><dt>Node.js / OS</dt><dd>${escapeHtml(envInfo.nodeVersion)} (${escapeHtml(envInfo.platform)})</dd></div>
        <div><dt>Uptime</dt><dd>${escapeHtml(envInfo.uptimeSeconds)}s</dd></div>
        <div><dt>Memória (RSS / Heap)</dt><dd>${envInfo.memoryMb.rss} MB / ${envInfo.memoryMb.heapUsed} MB</dd></div>
      </dl>
      <div class="links">
        <a href="/health">/health (JSON)</a>
        <a href="/api/status">/api/status (JSON)</a>
        <a href="/api/netcheck">/api/netcheck (JSON)</a>
        <a href="/">Atualizar página</a>
      </div>
      <div style="margin-top: 12px;">
        <button id="netcheck-btn" type="button">Testar CoreDNS &amp; Egress Internet</button>
        <pre id="netcheck-out" class="muted" style="margin: 8px 0 0; font-size: 0.82rem; white-space: pre-wrap;"></pre>
      </div>
    </section>

    <section class="card">
      <h2>Banco de Dados MySQL ${dbBadge}</h2>
      ${dbDetails}

      <form id="check-form">
        <input id="msg" type="text" maxlength="255" placeholder="Mensagem de teste para gravar no MySQL..." value="Deploy verificado com sucesso" />
        <button type="submit" ${dbStatus.connected ? "" : "disabled"}>Gravar teste no MySQL</button>
      </form>
      <p id="form-status" class="muted" style="margin: 0 0 10px; font-size: 0.88rem;"></p>

      <table>
        <thead>
          <tr><th>ID</th><th>Mensagem</th><th>Pod</th><th>Criado em</th></tr>
        </thead>
        <tbody>${checkRows}</tbody>
      </table>
    </section>

    <section class="card">
      <h2>Variáveis de Ambiente</h2>
      <table>
        <thead>
          <tr><th>Variável</th><th>Status / Valor</th></tr>
        </thead>
        <tbody>${envRows}</tbody>
      </table>
    </section>
  </main>

  <script>
    const form = document.getElementById("check-form");
    const statusEl = document.getElementById("form-status");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = document.getElementById("msg");
      statusEl.textContent = "Gravando no MySQL...";
      try {
        const res = await fetch("/api/check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: input.value })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Erro ao gravar");
        statusEl.textContent = "Registro #" + data.id + " gravado! Recarregando...";
        window.location.reload();
      } catch (err) {
        statusEl.textContent = "Falha: " + err.message;
      }
    });

    const netBtn = document.getElementById("netcheck-btn");
    const netOut = document.getElementById("netcheck-out");
    netBtn.addEventListener("click", async () => {
      netBtn.disabled = true;
      netOut.textContent = "Executando teste de CoreDNS e egress...";
      try {
        const res = await fetch("/api/netcheck");
        const data = await res.json();
        netOut.textContent = JSON.stringify(data, null, 2);
      } catch (err) {
        netOut.textContent = "Falha: " + err.message;
      } finally {
        netBtn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, {
      status: "ok",
      hostname: os.hostname(),
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  }

  if (req.method === "GET" && url.pathname === "/api/status") {
    const [envInfo, dbStatus] = [getEnvironmentInfo(req), await checkDatabase()];
    return sendJson(res, 200, { environment: envInfo, database: dbStatus });
  }

  if (req.method === "GET" && url.pathname === "/api/netcheck") {
    const net = await checkNetwork();
    return sendJson(res, 200, net);
  }

  if (req.method === "POST" && url.pathname === "/api/check") {
    try {
      const raw = await readRequestBody(req);
      let message = "Teste de escrita OK";
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.message) message = parsed.message;
        } catch {
          message = raw;
        }
      }
      const result = await insertDatabaseCheck(message);
      return sendJson(res, 201, result);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || String(err) });
    }
  }

  if (req.method === "GET" && url.pathname === "/") {
    const envInfo = getEnvironmentInfo(req);
    const dbStatus = await checkDatabase();
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    return res.end(renderHtml(envInfo, dbStatus));
  }

  return sendJson(res, 404, { error: "Rota não encontrada" });
});

server.listen(PORT, HOST, () => {
  console.log(`Servidor de teste escutando em http://${HOST}:${PORT}`);
});

function shutdown(signal) {
  console.log(`Recebido ${signal}, encerrando servidor...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
