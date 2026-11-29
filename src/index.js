export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // API health check
    if (url.pathname === "/api/health") {
      return Response.json({
        status: "success",
        message: "FIT AFTER 30 backend is running"
      });
    }

    // Serve the existing website
    return env.ASSETS.fetch(request);
  }
};
