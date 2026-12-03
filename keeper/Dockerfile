# Skyfloor keeper, and the Telegram alerts (same image, `node src/alerts-main.js`). Settings come from
# the environment (see src/main.js and src/alerts-main.js); pass keys and tokens as secrets, never bake
# them into the image.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
# where the alerts keep watched accounts; a volume mounted here starts out owned by node
RUN mkdir /data && chown node:node /data
USER node
ENV HEALTH_PORT=8080
EXPOSE 8080
CMD ["node", "src/main.js"]
