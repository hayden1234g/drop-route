FROM node:22-alpine
WORKDIR /app
COPY package.json *.js ./
ENV DR_DB=/data/drop-route.db APP_TZ=America/Chicago TZ=America/Chicago PORT=8787
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "server.js"]
