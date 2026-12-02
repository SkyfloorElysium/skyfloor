# Skyfloor keeper. Settings come from the environment (see src/main.js); pass the key as a secret,
# never bake it into the image.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
USER node
ENV HEALTH_PORT=8080
EXPOSE 8080
CMD ["node", "src/main.js"]
