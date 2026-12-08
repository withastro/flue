/**
 * Runtime-safe application composition for the authored `app.ts` entrypoint.
 *
 * `app.ts` IS the route map: its default {@link Fetchable} export owns the
 * request pipeline and mounts agent routers and any other routes explicitly
 * (e.g. `app.route('/agents/triage', createAgentRouter(IssueTriage))`).
 */

import { type Context, Hono } from 'hono';
import { InvalidRequestError, toHttpResponse } from './errors.ts';
import { addressedAgentName, isInstanceId, requireRuntime } from './instance-http.ts';
import type { Agent } from './types.ts';

/**
 * The contract for the default export of `app.ts`: any object with a
 * compatible `fetch()`, including a `new Hono()` instance.
 */
export interface Fetchable {
	fetch(request: Request, env?: unknown, ctx?: unknown): Response | Promise<Response>;
}

/**
 * Build the Hono sub-app serving one agent's HTTP surface, one instance per
 * `/:id`: `app.route('/agents/triage', createAgentRouter(IssueTriage))`. It
 * carries no authentication; compose middleware in the host app.
 */
export function createAgentRouter(agent: Agent): Hono {
	const agentName = addressedAgentName(agent, 'createAgentRouter');

	const app = new Hono();
	const serve = (c: Context) => {
		const id = c.req.param('id') ?? '';
		if (!isInstanceId(id)) {
			throw new InvalidRequestError({
				reason: 'Agent instance URLs must end with a non-empty instance id segment.',
			});
		}
		const tail = c.req.param('tail');
		const runtime = requireRuntime('createAgentRouter');
		return runtime.handle({
			agentName: runtime.agents.agentNameOf(agent) ?? agentName,
			id,
			request: c.req.raw,
			tail: tail === undefined ? '' : `/${tail}`,
		});
	};
	app.all('/:id', serve);
	app.all('/:id/:tail{.+}', serve);
	app.onError((err, c) => toHttpResponse(err, { request: c.req.raw }));
	return app;
}
