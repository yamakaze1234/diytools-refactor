FROM node:24-bookworm-slim@sha256:e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1
WORKDIR /app
COPY server.mjs /app/server.mjs
COPY dist/web/ /app/dist/web/
USER node
CMD ["node", "/app/server.mjs"]
