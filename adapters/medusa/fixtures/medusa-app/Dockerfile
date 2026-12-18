# Medusa application image for the benchmark.
#
# Base image digest resolved from Docker Hub on 2026-12-17.
# Medusa packages are pinned exactly in package.json (2.24.3).
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

ARG MEDUSA_VERSION=2.24.3

ENV NODE_ENV=production \
    DISABLE_MEDUSA_ADMIN=true \
    npm_config_update_notifier=false

WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json ./

# Fail the build if compose and package.json disagree about the pinned version.
RUN node -e "const p=require('./package.json');const v=process.env.MEDUSA_VERSION||'${MEDUSA_VERSION}';if(p.dependencies['@medusajs/medusa']!==v){console.error('package.json pins '+p.dependencies['@medusajs/medusa']+' but compose asks for '+v);process.exit(1)}"

# NOTE: no lockfile is committed yet. The exact top-level versions are pinned;
# transitive resolution must be frozen with a committed package-lock.json at
# integration time (see README "Known gaps").
RUN npm install --include=dev --no-audit --no-fund

COPY . .

RUN npm run build

EXPOSE 9000

CMD ["sh", "-lc", "npm run start"]
