FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV PORT=3000
ENV DB_PATH=/app/data/proxy.db

EXPOSE 3000
CMD ["node", "--use-env-proxy", "src/server.js"]
