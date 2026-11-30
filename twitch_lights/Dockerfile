FROM node:24-alpine
WORKDIR /app
COPY src/ ./src/
COPY public/ ./public/
COPY distribution.json ./
ENV NODE_ENV=production
EXPOSE 8099
CMD ["node", "src/main.mjs"]
