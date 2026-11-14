FROM node:18-alpine AS build
WORKDIR /app
COPY . .
RUN npm ci

FROM nginx:1.24
COPY --from=build /app/dist /usr/share/nginx/html
