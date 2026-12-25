# Hardened sandboxed media/doc worker image:
# - Patched Poppler (NO Ghostscript -dSAFER)
# - WeasyPrint (Pango/HarfBuzz for Bengali & ornate S8 / Marriage Bio-Data)
# - Local pinned Noto EN / Devanagari / Bengali fonts (zero tofu, zero CDN flicker)
# - Non-root user, intended to run with read_only + cap_drop ALL + no outbound net
FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
      poppler-utils \
      weasyprint \
      fonts-noto-core \
      fonts-noto-extra \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home mediaworker

USER 10001
WORKDIR /work
CMD ["sh", "-c", "echo 'worker-media sandbox ready (poppler + weasyprint + noto)' && sleep infinity"]
