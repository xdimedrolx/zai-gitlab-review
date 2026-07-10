# Zero runtime dependencies — just node + the source.
FROM node:20-alpine

WORKDIR /app
COPY src ./src
COPY package.json ./

# CMD, not ENTRYPOINT: GitLab's docker executor prepends an image ENTRYPOINT to
# its own shell command, which would run the tool as PID 1 from WORKDIR /app and
# skip the job's `script:` entirely (breaking repo-relative file reads).
# `docker run --rm -e ZAI_API_KEY=... image` still works via CMD.
CMD ["node", "/app/src/index.js"]
