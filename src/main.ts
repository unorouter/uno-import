// One binary, two containers: `uno-import` is the API and worker, `uno-import browser` owns
// Chrome. They run as different users, and only the first one is given any secret.
if (process.argv[2] === "browser") {
  const host = await import("./worker/browser-host");
  await host.runBrowserHost();
} else {
  await import("./elysia");
}

export {};
