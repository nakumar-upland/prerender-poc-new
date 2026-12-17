FROM node:22-bookworm AS base
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./

FROM base AS egress
COPY --chown=node:node destinations.js proxy.js ./
USER node
CMD ["node", "proxy.js"]

FROM mcr.microsoft.com/playwright:v1.66.0-noble AS renderer
ENV PATH="/opt/node22/bin:${PATH}"
WORKDIR /app
COPY --from=base /usr/local/bin/node /opt/node22/bin/node
COPY --from=base /usr/local/lib/node_modules/npm /opt/node22/lib/npm
COPY --chown=pwuser:pwuser package.json package-lock.json ./
RUN node /opt/node22/lib/npm/bin/npm-cli.js ci --omit=dev
COPY --chown=pwuser:pwuser destinations.js server.js ./
USER pwuser
CMD ["node", "server.js"]

FROM renderer AS renderer-corporate
USER root
RUN --mount=type=secret,id=renderer_ca,required=true \
    apt-get update \
    && apt-get install -y --no-install-recommends libnss3-tools \
    && rm -rf /var/lib/apt/lists/* \
    && db=/home/pwuser/.local/share/pki/nssdb \
    && mkdir -p "$db" \
    && certutil -N --empty-password -d "sql:$db" \
    && certutil -A -d "sql:$db" -n "Local organization root CA" -t "C,," -i /run/secrets/renderer_ca \
    && chown -R pwuser:pwuser /home/pwuser/.local
USER pwuser

FROM renderer AS test
COPY --chown=pwuser:pwuser test ./test
CMD ["node", "--test", "test/destinations.test.js", "test/render.integration.js"]
