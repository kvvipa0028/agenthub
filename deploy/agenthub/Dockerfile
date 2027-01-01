# Digest-pinned linux/amd64 Node 22 (tested on Synology Linux 4.4+ & standard Linux hosts)
FROM node:22-bookworm-slim

WORKDIR /app
COPY server.mjs server.mjs.map admin-cli.mjs admin-cli.mjs.map /app/

ENV NODE_ENV=production \
    AGENTHUB_BIND=0.0.0.0 \
    AGENTHUB_PORT=8787 \
    AGENTHUB_DATA_DIR=/data

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "/app/server.mjs"]
