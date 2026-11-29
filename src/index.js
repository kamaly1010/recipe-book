
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        status: "success",
        message: "RECIPE-BOOK backend is running"
      });
    }

    return env.ASSETS.fetch(request);
  }
};
