FROM node:26-bookworm-slim

WORKDIR /app
COPY tools/collab/service.mjs /app/service.mjs

EXPOSE 8787
ENTRYPOINT ["node", "/app/service.mjs", "serve"]
