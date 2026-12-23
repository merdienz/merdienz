import { isCoderedEmitterEnabled } from '../codered/flag.js';
import { authenticatePollToken, createLink, listLinks, promoteNextSecret, revokeLink, rotateSigningSecret } from '../codered/links.js';
import { pollEvents } from '../codered/poll.js';

function flagOff(config) {
  return !isCoderedEmitterEnabled(config) && !isCoderedEmitterEnabled(process.env);
}

function notFound(reply) {
  return reply.code(404).send({ error: 'not found', code: 'NOT_FOUND' });
}

export async function coderedRoutes(fastify) {
  fastify.addHook('onRequest', async (request, reply) => {
    const path = String(request.url || '').split('?')[0];
    if (!path.startsWith('/v1/code-red')) return;
    if (flagOff(fastify.config)) return notFound(reply);
  });

  fastify.get('/v1/code-red/events', async (request, reply) => {
    if (flagOff(fastify.config)) return notFound(reply);
    const auth = await authenticatePollToken(fastify.db, request.headers.authorization);
    if (!auth.ok) {
      return reply.code(auth.status).send({
        error: auth.status === 403 ? 'forbidden' : 'unauthorized',
        code: auth.status === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED',
      });
    }
    const result = await pollEvents(fastify.db, fastify.config, {
      tenantLinkId: auth.tenantLinkId,
      cursor: request.query?.cursor,
      limit: request.query?.limit,
    });
    return reply.code(result.status).send(result.body);
  });

  fastify.post('/v1/code-red/links', { preHandler: fastify.authenticate }, async (request, reply) => {
    if (flagOff(fastify.config)) return notFound(reply);
    try {
      const created = await createLink(fastify.db, fastify.config, {
        userId: request.user.id,
        projectRef: request.body?.project_ref,
        intakeUrl: request.body?.intake_url,
      });
      return reply.code(201).send(created);
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message, code: err.code || 'ERROR' });
    }
  });

  fastify.get('/v1/code-red/links', { preHandler: fastify.authenticate }, async (request, reply) => {
    if (flagOff(fastify.config)) return notFound(reply);
    return { links: await listLinks(fastify.db, request.user.id) };
  });

  fastify.post('/v1/code-red/links/:id/rotate', { preHandler: fastify.authenticate }, async (request, reply) => {
    if (flagOff(fastify.config)) return notFound(reply);
    try {
      return await rotateSigningSecret(fastify.db, fastify.config, {
        userId: request.user.id,
        linkId: request.params.id,
      });
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message, code: err.code || 'ERROR' });
    }
  });

  fastify.post('/v1/code-red/links/:id/promote', { preHandler: fastify.authenticate }, async (request, reply) => {
    if (flagOff(fastify.config)) return notFound(reply);
    try {
      return await promoteNextSecret(fastify.db, fastify.config, {
        userId: request.user.id,
        linkId: request.params.id,
      });
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message, code: err.code || 'ERROR' });
    }
  });

  fastify.post('/v1/code-red/links/:id/revoke', { preHandler: fastify.authenticate }, async (request, reply) => {
    if (flagOff(fastify.config)) return notFound(reply);
    try {
      return await revokeLink(fastify.db, { userId: request.user.id, linkId: request.params.id });
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message, code: err.code || 'ERROR' });
    }
  });

  fastify.all('/v1/code-red/*', async (request, reply) => {
    if (flagOff(fastify.config)) return notFound(reply);
    return notFound(reply);
  });
}
