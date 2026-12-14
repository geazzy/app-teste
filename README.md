# Portal Eventos — App de Teste de Infraestrutura

Aplicação Node.js mínima criada para validar o ambiente Kubernetes do DACOM/UTFPR-CM (`https://portal-eventos.dacom.cm.utfpr.edu.br`):

- Escuta em `0.0.0.0:8080`
- Página inicial (`GET /`) exibindo dados do Pod, headers de HTTPS/Ingress, variáveis de ambiente (sem expor senhas) e diagnóstico do MySQL 8.4
- Teste de escrita e persistência no MySQL (`POST /api/check`), gravando na tabela `infra_checks`
- Endpoints JSON para health check e diagnóstico: `GET /health`, `GET /api/status` e `GET /api/netcheck` (testa CoreDNS + egress internet)

## Rodando localmente

```bash
npm install
npm start
# Acesse http://localhost:8080
```

Sem MySQL local, a aplicação inicia normalmente e exibe o erro de conexão no painel (permitindo validar o servidor HTTP).

## Testando com Docker

```bash
docker build -t portal-eventos-teste .
docker run --rm -p 8080:8080 portal-eventos-teste
```

## Próximos passos para deploy no DACOM

1. O workflow já foi copiado para `.github/workflows/deploy.yml`.
2. Cadastre os 3 secrets no GitHub (**Settings → Secrets and variables → Actions → New Repository secrets**): `HARBOR_USERNAME`, `HARBOR_PASSWORD` e `DACOM_DEPLOY_TOKEN`.
3. Confirme que `email.recebido.md` e `project.yaml` **não** serão commitados (já estão no `.gitignore`).
4. Faça `git push` na branch `main` e acompanhe na aba **Actions**.
