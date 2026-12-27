import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { Client } = require('pg');
const argon2 = require('argon2');

// The database address and password come only from DATABASE_URL (set on Render).
async function connect() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  let u;
  try { u = new URL(process.env.DATABASE_URL); } catch { throw new Error('DATABASE_URL is not a valid address (special characters in the password must be %-encoded)'); }
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  const c = new Client({
    host: u.hostname, port: parseInt(u.port || '5432'), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    database: u.pathname.slice(1) || 'postgres', ssl: local ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10_000, statement_timeout: 30_000, query_timeout: 35_000,
  });
  await c.connect();
  console.log('[seed] Connected');
  return c;
}

async function main() {
  const email    = process.env.BOOTSTRAP_ADMIN_EMAIL;
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;   // used once, to create the first admin

  const client = await connect();

  // PRISMA IMPLICIT M2M COLUMN ORDER (alphabetical by model name):
  // _RolePermissions: A=Permission.id, B=Role.id  (P < R)
  // _UserRoles:       A=Role.id,       B=User.id   (R < U)

  console.log('[seed] Rebuilding permissions with correct Prisma M2M column order...');

  // 1. Permissions
  const perms = ['*','users.create','users.read','users.update','users.delete','users.restore',
    'roles.manage','products.create','products.read','products.update','products.delete',
    'categories.manage','warehouses.manage','warehouses.read','vendors.manage','vendors.read',
    'inventory.read','inventory.stock_in','inventory.stock_out','inventory.transfer',
    'inventory.adjust','inventory.reconcile','imei.read','imei.manage',
    'marketplace.read','marketplace.manage','reports.export','imports.run'];

  for (const code of perms)
    await client.query(
      `INSERT INTO permissions(id,code,"createdAt","updatedAt") VALUES(gen_random_uuid()::text,$1,now(),now()) ON CONFLICT(code) DO NOTHING`,
      [code]
    );
  console.log('[seed] Permissions seeded.');

  // 2. Roles
  await client.query(`INSERT INTO roles(id,name,description,"createdAt","updatedAt") VALUES(gen_random_uuid()::text,'ADMIN','Full access',now(),now()) ON CONFLICT(name) DO NOTHING`);
  await client.query(`INSERT INTO roles(id,name,description,"createdAt","updatedAt") VALUES(gen_random_uuid()::text,'STAFF','Showroom staff — configure permissions in Users & Access',now(),now()) ON CONFLICT(name) DO NOTHING`);

  // 3. Get IDs
  const adminRole = await client.query(`SELECT id FROM roles WHERE name='ADMIN' LIMIT 1`);
  const wildPerm  = await client.query(`SELECT id FROM permissions WHERE code='*' LIMIT 1`);
  const adminRoleId = adminRole.rows[0]?.id;
  const wildPermId  = wildPerm.rows[0]?.id;
  if (!adminRoleId || !wildPermId) throw new Error('ADMIN role or * permission missing');
  console.log(`[seed] ADMIN role: ${adminRoleId.slice(0,8)}, * perm: ${wildPermId.slice(0,8)}`);

  // 4. Link ADMIN to the wildcard permission.
  //
  // This block used to DELETE every row from _RolePermissions and _UserRoles
  // before rebuilding them. Because the seed runs on every deploy and every
  // Render restart, that silently wiped the permissions an admin had granted
  // and un-assigned every staff member's role — which looked like permissions
  // "turning themselves off" hours after being set. The seed now only ensures
  // the bootstrap admin can always get in, and never removes anything.
  await client.query(
    `INSERT INTO "_RolePermissions"("A","B") VALUES($1,$2) ON CONFLICT DO NOTHING`,
    [wildPermId, adminRoleId]  // A=permission, B=role
  );
  console.log('[seed] ADMIN -> * ensured.');

  // 5. STAFF starting permissions — applied only when the role has none yet,
  // so an administrator's later edits are never reverted.
  const staffRole = await client.query(`SELECT id FROM roles WHERE name='STAFF' LIMIT 1`);
  const staffRoleId = staffRole.rows[0]?.id;
  if (staffRoleId) {
    const existingStaffPerms = await client.query(
      `SELECT COUNT(*)::int AS n FROM "_RolePermissions" WHERE "B"=$1`, [staffRoleId]
    );
    if ((existingStaffPerms.rows[0]?.n ?? 0) === 0) {
      const readPerms = await client.query(
        `SELECT id FROM permissions WHERE code IN ('products.read','vendors.read','warehouses.read','inventory.read','imei.read','marketplace.read')`
      );
      for (const row of readPerms.rows) {
        await client.query(
          `INSERT INTO "_RolePermissions"("A","B") VALUES($1,$2) ON CONFLICT DO NOTHING`,
          [row.id, staffRoleId]
        );
      }
      console.log(`[seed] STAFF seeded with ${readPerms.rows.length} starter perms (first run only).`);
    } else {
      console.log('[seed] STAFF already configured — left untouched.');
    }
  }

  // 6. Admin user
  if (!email) { console.log('[seed] BOOTSTRAP_ADMIN_EMAIL not set — existing users left as they are.'); await client.end(); return; }
  const existing = await client.query(`SELECT id FROM users WHERE email=$1 LIMIT 1`, [email]);
  let userId = existing.rows[0]?.id;
  if (!userId) {
    if (!password || password.length < 12) { console.log('[seed] Admin not created: set BOOTSTRAP_ADMIN_PASSWORD (12+ characters).'); await client.end(); return; }
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ins = await client.query(
      `INSERT INTO users(id,email,"passwordHash","fullName","isActive","createdAt","updatedAt") VALUES(gen_random_uuid()::text,$1,$2,'Administrator',true,now(),now()) RETURNING id`,
      [email, hash]
    );
    userId = ins.rows[0].id;
    console.log(`[seed] Admin user created: ${userId.slice(0,8)}`);
  } else {
    console.log(`[seed] Admin user exists: ${userId.slice(0,8)}`);
  }

  // 7. _UserRoles: A=Role.id, B=User.id  (Prisma alphabetical: Role < User)
  await client.query(
    `INSERT INTO "_UserRoles"("A","B") VALUES($1,$2) ON CONFLICT DO NOTHING`,
    [adminRoleId, userId]  // A=role, B=user
  );
  console.log('[seed] User -> ADMIN role linked (A=roleId, B=userId).');

  // 8. Verify Prisma can see it
  const verify = await client.query(`
    SELECT u.email, p.code
    FROM users u
    JOIN "_UserRoles" ur ON ur."B"=u.id
    JOIN roles r ON r.id=ur."A"
    JOIN "_RolePermissions" rp ON rp."B"=r.id
    JOIN permissions p ON p.id=rp."A"
    WHERE u.email=$1 AND p.code='*'`, [email]);

  if (!verify.rows.length) throw new Error('Verification failed — Prisma column order query returned nothing');
  console.log(`[seed] ✓ Verified with Prisma column order. Admin ready: ${email}`);

  await client.end();
}

main().catch(e => { console.error('[seed] FATAL:', e.message); process.exit(1); });
