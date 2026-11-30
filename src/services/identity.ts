// 用户身份：把 Neon Auth 的登录用户映射成本应用数据库里的用户 UUID。
import { asUser, type Database } from '../db/database.js';
import { DomainError, initialPreferences } from '../domain/preferences.js';
import { requestHash } from '../domain/hash.js';

/**
 * 首次登录时建立新闻账号。同一个 Neon Auth 用户（issuer + uid）永远得到同一个 UUID，
 * 所以不需要额外的映射表；重复调用是安全的。
 */
export async function provisionWebUser(db:Database, issuer:string, uid:string):Promise<string> {
  if (!issuer || !uid || uid.length > 128) throw new DomainError('FORBIDDEN');
  const h = await requestHash({purpose:'news-agent-neon-identity',issuer,uid});
  const id = `${h.slice(0,8)}-${h.slice(8,12)}-8${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;
  await asUser(db,id,async tx => {
    await tx.query('INSERT INTO users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING',[id]);
    await tx.query(`INSERT INTO user_preferences (user_id,document)
      SELECT id,$2::jsonb FROM users WHERE id=$1 AND status='active'
      ON CONFLICT (user_id) DO NOTHING`,[id,JSON.stringify(initialPreferences())]);
  });
  return id;
}

/** 仅供测试和运维脚本：用数据库拥有者角色直接建立一个用户。绝不能暴露在公开接口。 */
export async function createUser(ownerDb: Database): Promise<string> {
  return ownerDb.transaction(async (tx) => {
    const { rows } = await tx.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id');
    const id = rows[0]!.id;
    await tx.query(
      'INSERT INTO user_preferences (user_id, document) VALUES ($1, $2::jsonb) ON CONFLICT (user_id) DO NOTHING',
      [id, JSON.stringify(initialPreferences())],
    );
    return id;
  });
}
