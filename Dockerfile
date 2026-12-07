# The Drop Route backend (server/), built from the repo root so pi-deployer can build it.
# Only server/ goes into the image; the phone page (index.html) stays on GitHub Pages.
FROM node:22-alpine
WORKDIR /app
COPY server/package.json server/*.js ./
ENV DR_DB=/data/drop-route.db APP_TZ=America/Chicago TZ=America/Chicago PORT=8000
VOLUME ["/data"]
EXPOSE 8000
CMD ["node", "server.js"]
