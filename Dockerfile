# Insurable on a server: the agent on Hedera testnet, with anvil inside for the Base fork replay.
# Secrets are never in the image: .env and .state/ (agent, keeper and buyer keys, the book) are mounted at run time
# (docker-compose.yml). Build: docker compose build. Foundry is pinned to the version the repo was tested with.

# ---- contracts: the artifacts the server reads (RescueRight and ReplayFeed for the fork, ABIs for CoverFactory and ERC-8004)
FROM ghcr.io/foundry-rs/foundry:v1.5.1 AS contracts
USER root
WORKDIR /contracts
COPY contracts/foundry.toml ./
COPY contracts/lib ./lib
COPY contracts/src ./src
RUN forge build

# ---- the app
FROM node:22-bookworm-slim
WORKDIR /app
# anvil for the Base fork (Foundry's image is Ubuntu 22.04, glibc 2.35; bookworm has 2.36)
COPY --from=ghcr.io/foundry-rs/foundry:v1.5.1 /usr/local/bin/anvil /usr/local/bin/anvil
COPY package.json package-lock.json ./
# runtime dependencies only; tsx (a devDependency) globally, since the server runs from TypeScript sources
RUN npm ci --omit=dev --no-audit --no-fund && npm install -g --no-audit --no-fund tsx@4.23.15 && npm cache clean --force
COPY tsconfig.json ./
COPY src ./src
COPY data ./data
COPY deployments/hedera-testnet.json ./deployments/hedera-testnet.json
COPY --from=contracts /contracts/out ./contracts/out
RUN mkdir -p /app/.state && chown -R node:node /app/.state
ENV NODE_ENV=production NETWORK=testnet MODEL_BACKEND=api HOST=0.0.0.0 PORT=4402 ANVIL_BIN=/usr/local/bin/anvil
USER node
EXPOSE 4402
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:4402/icon.svg').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["tsx", "src/server/main.ts"]
