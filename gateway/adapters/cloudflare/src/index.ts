import { installHub, installPath, registry, type Env } from './env.ts';

export { InstallHub } from './install-hub.ts';
export { GatewayRegistry } from './registry.ts';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const id = installPath(new URL(request.url).pathname);
      if (!id) return new Response('Invalid tunnel path', { status: 400 });
      return installHub(env, id).fetch(request);
    }
    return registry(env).fetch(request);
  },
} satisfies ExportedHandler<Env>;
