# Dockerfile — lets Glama (or any sandbox) build and introspect this MCP server.
# Builds from this repository's source (no npm package required) and runs the stdio entrypoint.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci --ignore-scripts && npm run build && npm prune --omit=dev && npm install -g --ignore-scripts .
ENTRYPOINT ["mcp-isap"]
