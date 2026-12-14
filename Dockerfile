FROM node:20-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && git config --global url.https://github.com/.insteadOf ssh://git@github.com/ && npm install --omit=dev && apt-get purge -y --auto-remove git && rm -rf /var/lib/apt/lists/*

COPY src ./src
EXPOSE 3000

CMD ["npm", "start"]
