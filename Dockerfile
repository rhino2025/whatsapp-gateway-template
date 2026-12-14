FROM node:20-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN apt-get update && apt-get install -y --no-install-recommends git \\n    && npm install --omit=dev \\n    && apt-get purge -y --auto-remove git \\n    && rm -rf /var/lib/apt/lists/*

COPY src ./src
EXPOSE 3000

CMD ["npm", "start"]
