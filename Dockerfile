FROM node:20-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY server.js ./
RUN mkdir -p /var/data
ENV PORT=3000 DB_FILE=/var/data/babin.sqlite
EXPOSE 3000
CMD ["npm","start"]
