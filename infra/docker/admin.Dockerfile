# The admin console (Next.js, standalone output). The API address is part of the build, so build once per environment:
#   docker build -f infra/docker/admin.Dockerfile --build-arg NEXT_PUBLIC_API_URL=https://api.example .
FROM node:24-slim AS build
RUN corepack enable
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages packages
COPY apps/admin apps/admin
RUN pnpm install --frozen-lockfile --filter @barakah/contracts... \
 && pnpm install --frozen-lockfile --filter @barakah/admin...
ARG NEXT_PUBLIC_API_URL
# where the console links to: the business app, the public site and the partner hub
ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_SITE_URL
ARG NEXT_PUBLIC_PARTNER_URL
# optional: the parent domain the apps share (.example.com), so a chosen language carries across them
ARG NEXT_PUBLIC_LOCALE_COOKIE_DOMAIN=
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL NEXT_PUBLIC_PARTNER_URL=$NEXT_PUBLIC_PARTNER_URL NEXT_PUBLIC_LOCALE_COOKIE_DOMAIN=$NEXT_PUBLIC_LOCALE_COOKIE_DOMAIN NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @barakah/contracts build && pnpm --filter @barakah/admin build
# The source maps leave what is served: the API reads them (from the shared /sourcemaps volume) to turn a browser
# error's stack trace back into real files and lines. Nobody can download them from the site.
RUN mkdir -p /maps && cd apps/admin/.next && find static -name '*.map' | while read -r f; do \
      mkdir -p "/maps/$(dirname "$f")" && mv "$f" "/maps/$f"; done

FROM node:24-slim
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3003 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build /repo/apps/admin/.next/standalone ./
COPY --from=build /repo/apps/admin/.next/static ./apps/admin/.next/static
# Next's standalone output leaves public/ behind: the favicon and app icons live there.
COPY --from=build /repo/apps/admin/public ./apps/admin/public
COPY --from=build /maps /app/sourcemaps
RUN mkdir -p /sourcemaps && chown node:node /sourcemaps
USER node
EXPOSE 3003
# this release's maps replace the last one's in the shared volume, then the app starts
CMD ["sh", "-c", "rm -rf /sourcemaps/admin && mkdir -p /sourcemaps/admin && cp -r /app/sourcemaps/. /sourcemaps/admin/ ; exec node apps/admin/server.js"]
