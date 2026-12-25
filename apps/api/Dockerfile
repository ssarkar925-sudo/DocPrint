FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared-public/package.json packages/shared-public/
COPY packages/shared-admin/package.json packages/shared-admin/
COPY apps/worker-media/package.json apps/worker-media/
COPY apps/api/package.json apps/api/
RUN npm ci --omit=optional
COPY packages packages
COPY apps/worker-media apps/worker-media
COPY apps/api apps/api
RUN npm -w @docprint/shared-public run build \
 && npm -w @docprint/shared-admin run build \
 && npm -w @docprint/worker-media run build \
 && npm -w @docprint/api run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/packages/shared-public ./packages/shared-public
COPY --from=build /app/packages/shared-admin ./packages/shared-admin
COPY --from=build /app/apps/worker-media ./apps/worker-media
COPY --from=build /app/apps/api ./apps/api
USER node
EXPOSE 4000 4001
CMD ["node", "apps/api/dist/server.js"]
