// @ts-nocheck
import { Hono } from 'npm:hono';
import { cors } from 'npm:hono/cors';
import { logger } from 'npm:hono/logger';
import { createClient } from 'jsr:@supabase/supabase-js@2.49.8';
import * as kv from './kv_store.tsx';
const app = new Hono();

// Enable logger
app.use('*', logger(console.log));

// Enable CORS for all routes and methods
app.use(
  '/*',
  cors({
    origin: '*',
    allowHeaders: ['Content-Type', 'Authorization'],
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    exposeHeaders: ['Content-Length'],
    maxAge: 600,
  }),
);

// Health check endpoint
app.get('/make-server-be81afe8/health', (c) => {
  return c.json({ status: 'ok' });
});

app.post('/make-server-be81afe8/admin/reject-user', async (c) => {
  const requestId = crypto.randomUUID();
  console.log(`[reject-user] request received`, { requestId });

  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    console.warn(`[reject-user] missing authorization header`, { requestId });
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const token = authHeader.replace('Bearer ', '').trim();
  if (!token) {
    console.warn(`[reject-user] empty bearer token`, { requestId });
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

  if (!supabaseUrl || !serviceRoleKey) {
    console.error(`[reject-user] missing Supabase service configuration`, { requestId });
    return c.json({ error: 'Server configuration error' }, 500);
  }

  let body: { userId?: string };
  try {
    body = await c.req.json();
  } catch (error) {
    console.warn(`[reject-user] invalid JSON body`, { requestId, error });
    return c.json({ error: 'Invalid request body' }, 400);
  }

  if (!body?.userId || typeof body.userId !== 'string') {
    console.warn(`[reject-user] missing userId`, { requestId });
    return c.json({ error: 'userId is required' }, 400);
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false },
  });

  const { data: authUserData, error: authUserError } = await supabaseAdmin.auth.getUser(token);
  if (authUserError || !authUserData?.user) {
    console.warn(`[reject-user] failed to validate admin token`, { requestId, error: authUserError });
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const adminUserId = authUserData.user.id;

  const { data: adminProfile, error: adminProfileError } = await supabaseAdmin
    .from('user_profiles')
    .select('role')
    .eq('id', adminUserId)
    .maybeSingle();

  if (adminProfileError) {
    console.error(`[reject-user] failed to load admin profile`, { requestId, error: adminProfileError });
    return c.json({ error: 'Unable to validate admin status' }, 500);
  }

  if (adminProfile?.role !== 'admin') {
    console.warn(`[reject-user] non-admin attempted cleanup`, { requestId, adminUserId });
    return c.json({ error: 'Forbidden' }, 403);
  }

  if (body.userId === adminUserId) {
    console.warn(`[reject-user] admin attempted to delete self`, { requestId, adminUserId });
    return c.json({ error: 'Cannot delete active admin' }, 400);
  }

  const { data: targetProfile, error: targetProfileError } = await supabaseAdmin
    .from('user_profiles')
    .select('role')
    .eq('id', body.userId)
    .maybeSingle();

  if (targetProfileError) {
    console.error(`[reject-user] failed to lookup target profile`, { requestId, error: targetProfileError });
    return c.json({ error: 'Failed to lookup user' }, 500);
  }

  if (!targetProfile) {
    console.warn(`[reject-user] profile not found`, { requestId, userId: body.userId });
    return c.json({ error: 'User not found' }, 404);
  }

  if (targetProfile.role === 'admin') {
    console.warn(`[reject-user] attempted to delete admin account`, { requestId, userId: body.userId });
    return c.json({ error: 'Cannot remove administrator accounts' }, 400);
  }

  const { error: deleteAuthError } = await supabaseAdmin.auth.admin.deleteUser(body.userId);
  if (deleteAuthError && deleteAuthError.message !== 'User not found') {
    console.error(`[reject-user] failed to delete auth user`, { requestId, error: deleteAuthError });
    return c.json({ error: 'Failed to delete auth user' }, 500);
  }

  const { error: deleteProfileError } = await supabaseAdmin
    .from('user_profiles')
    .delete()
    .eq('id', body.userId);

  if (deleteProfileError) {
    console.error(`[reject-user] failed to delete profile`, { requestId, error: deleteProfileError });
    return c.json({ error: 'Auth user deleted but profile cleanup failed' }, 500);
  }

  console.log(`[reject-user] cleanup complete`, { requestId, userId: body.userId });
  return c.json({ success: true });
});

Deno.serve(app.fetch);
