const listingImagePath = /^\/listing\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.(?:png|jpe?g)$/i;

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (
      pathname.length > 1025 ||
      !pathname.startsWith("/listing/") ||
      !listingImagePath.test(pathname)
    ) {
      return new Response(null, { status: 404 });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    }

    const key = pathname.slice(1);
    const object = request.method === "HEAD"
      ? await env.IMAGES.head(key)
      : await env.IMAGES.get(key);
    const contentType = object?.httpMetadata?.contentType;
    if (!object || (contentType !== "image/png" && contentType !== "image/jpeg")) {
      return new Response(null, { status: 404 });
    }

    return new Response(request.method === "GET" ? object.body : null, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(object.size),
        ETag: object.httpEtag,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
};
