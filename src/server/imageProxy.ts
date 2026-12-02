// White-Labeled Backend-Controlled Image Upload & Proxy Engine for cdsure
// Keeps storage provider credentials, URLs, and errors strictly internal.

import { verifyFirebaseToken } from './auth';
import {
  getCloudinaryConfig,
  resolveCloudinaryFolder,
  validateCloudinaryImageInput,
  signCloudinaryParams,
} from './cloudinary';
import { checkRateLimit, getClientIp } from './rateLimit';

const GENERIC_UPLOAD_ERROR = 'Image upload failed, please try again - cdsure.';

const IMAGE_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function jsonRes(payload: any, status: number = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...IMAGE_CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

async function ensureImageTable(db: any) {
  if (!db) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS cloudinary_images (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        user_email TEXT,
        user_name TEXT,
        category TEXT NOT NULL,
        folder TEXT NOT NULL,
        public_id TEXT UNIQUE NOT NULL,
        secure_url TEXT NOT NULL,
        format TEXT,
        bytes INTEGER DEFAULT 0,
        width INTEGER DEFAULT 0,
        height INTEGER DEFAULT 0,
        status TEXT DEFAULT 'pending',
        related_id TEXT,
        review_note TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        reviewed_at TEXT
      )`
    )
    .run()
    .catch(() => {});
}

function hasValidImageMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return true;
  }
  // WEBP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true;
  }
  return false;
}

/**
 * POST /api/image/upload
 * Accepts multipart/form-data (`file`, optional `category`, optional `related_id`),
 * stores the image via server-side credentials, persists metadata in D1,
 * and returns a white-labeled `/api/image/:id` URL.
 */
export async function handleImageUpload(request: Request, env: any): Promise<Response> {
  try {
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
    const auth = await verifyFirebaseToken(authHeader, env?.FIREBASE_PROJECT_ID || 'cdsure-c360f', {
      allowDevSynthetic: Boolean(env?.ALLOW_DEV_SYNTHETIC),
    });
    if (!auth.success || !auth.user) {
      return jsonRes({ success: false, error: auth.error || 'Authentication required.' }, 401);
    }

    const rl = checkRateLimit(`img_up:${auth.user.uid}:${getClientIp(request)}`, 25, 60_000);
    if (!rl.allowed) {
      return jsonRes({ success: false, error: GENERIC_UPLOAD_ERROR }, 429);
    }

    const contentType = request.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      return jsonRes({ success: false, error: 'Please upload an image file using multipart form data.' }, 400);
    }

    const formData = await request.formData();
    const fileEntry = formData.get('file');
    if (!fileEntry || typeof fileEntry === 'string') {
      return jsonRes({ success: false, error: 'No image file provided.' }, 400);
    }

    const file = fileEntry as File;
    const validation = validateCloudinaryImageInput({
      fileName: file.name,
      fileType: file.type,
      fileSize: file.size,
    });
    if (!validation.valid) {
      return jsonRes({ success: false, error: validation.error || GENERIC_UPLOAD_ERROR }, 400);
    }

    const arrayBuffer = await file.arrayBuffer();
    const headerBytes = new Uint8Array(arrayBuffer.slice(0, 16));
    if (!hasValidImageMagicBytes(headerBytes)) {
      return jsonRes({ success: false, error: 'Only valid JPG, PNG, and WEBP images are allowed.' }, 400);
    }

    const config = getCloudinaryConfig(env);
    if (!config.apiKey || !config.apiSecret) {
      return jsonRes({ success: false, error: GENERIC_UPLOAD_ERROR }, 503);
    }

    const categoryRaw = String(formData.get('category') || formData.get('folder') || 'task-screenshots');
    const relatedIdRaw = formData.get('related_id') || formData.get('relatedId');
    const relatedId = relatedIdRaw ? String(relatedIdRaw).trim() : null;
    const { category, folder } = resolveCloudinaryFolder(categoryRaw);

    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signCloudinaryParams({ folder, timestamp }, config.apiSecret);

    const upstreamForm = new FormData();
    upstreamForm.append('file', new Blob([arrayBuffer], { type: file.type || 'image/jpeg' }), file.name || 'upload.jpg');
    upstreamForm.append('api_key', config.apiKey);
    upstreamForm.append('timestamp', String(timestamp));
    upstreamForm.append('signature', signature);
    upstreamForm.append('folder', folder);

    const upstreamRes = await fetch(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/upload`,
      {
        method: 'POST',
        body: upstreamForm,
      }
    );

    const uploadJson: any = await upstreamRes.json().catch(() => null);
    if (!upstreamRes.ok || !uploadJson?.secure_url || !uploadJson?.public_id) {
      return jsonRes({ success: false, error: GENERIC_UPLOAD_ERROR }, 502);
    }

    const internalId = `img_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const appImageUrl = `/api/image/${internalId}`;
    const storageSecureUrl = String(uploadJson.secure_url);
    const publicId = String(uploadJson.public_id);
    const nowIso = new Date().toISOString();
    const defaultStatus =
      category === 'profile-images' || category === 'campaign-images' || category === 'product-images'
        ? 'approved'
        : 'pending';

    const db = env?.DB;
    if (db) {
      await ensureImageTable(db);
      const userRow: any = await db
        .prepare('SELECT name, email FROM users WHERE id = ?')
        .bind(auth.user.uid)
        .first()
        .catch(() => null);

      await db
        .prepare(
          `INSERT INTO cloudinary_images
           (id, user_id, user_email, user_name, category, folder, public_id, secure_url, format, bytes, width, height, status, related_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          internalId,
          auth.user.uid,
          auth.user.email || userRow?.email || '',
          userRow?.name || auth.user.name || 'Member',
          category,
          folder,
          publicId,
          storageSecureUrl,
          String(uploadJson.format || '').toLowerCase(),
          Number(uploadJson.bytes || file.size),
          Number(uploadJson.width || 0),
          Number(uploadJson.height || 0),
          defaultStatus,
          relatedId,
          nowIso
        )
        .run()
        .catch(() => {});

      if (category === 'profile-images') {
        await db
          .prepare('UPDATE users SET avatar_url = ?, updated_at = ? WHERE id = ?')
          .bind(appImageUrl, nowIso, auth.user.uid)
          .run()
          .catch(() => {});
      } else if (category === 'verification') {
        await db
          .prepare('UPDATE users SET activation_proof_url = ?, updated_at = ? WHERE id = ?')
          .bind(appImageUrl, nowIso, auth.user.uid)
          .run()
          .catch(() => {});
      }
    }

    return jsonRes({
      success: true,
      id: internalId,
      url: appImageUrl,
      secure_url: appImageUrl,
      public_id: publicId,
      category,
      folder,
      format: String(uploadJson.format || '').toLowerCase(),
      bytes: Number(uploadJson.bytes || file.size),
      width: Number(uploadJson.width || 0),
      height: Number(uploadJson.height || 0),
      status: defaultStatus,
      created_at: nowIso,
    });
  } catch {
    return jsonRes({ success: false, error: GENERIC_UPLOAD_ERROR }, 500);
  }
}

/**
 * GET /api/image/:id
 * Serves stored images through a cdsure-controlled endpoint without exposing storage provider URLs.
 */
export async function handleGetImage(request: Request, env: any, rawId: string): Promise<Response> {
  try {
    const id = decodeURIComponent(String(rawId || '')).trim();
    if (!id || id.length > 180 || id.includes('..')) {
      return jsonRes({ success: false, error: 'Image not found.' }, 404);
    }

    const db = env?.DB;
    if (!db) {
      return jsonRes({ success: false, error: 'Image storage unavailable.' }, 503);
    }

    await ensureImageTable(db);
    const row: any = await db
      .prepare('SELECT id, secure_url, format FROM cloudinary_images WHERE id = ? OR public_id = ? LIMIT 1')
      .bind(id, id)
      .first()
      .catch(() => null);

    if (!row || !row.secure_url) {
      return jsonRes({ success: false, error: 'Image not found.' }, 404);
    }

    // Strict SSRF allowlist: only fetch verified HTTPS images from the configured media host
    let parsedTarget: URL;
    try {
      parsedTarget = new URL(String(row.secure_url));
    } catch {
      return jsonRes({ success: false, error: 'Invalid image source.' }, 404);
    }
    if (parsedTarget.protocol !== 'https:' || parsedTarget.hostname !== 'res.cloudinary.com') {
      return jsonRes({ success: false, error: 'Image source blocked.' }, 403);
    }

    const upstream = await fetch(parsedTarget.toString());
    if (!upstream.ok || !upstream.body) {
      return jsonRes({ success: false, error: 'Image could not be retrieved.' }, 404);
    }

    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    const safeContentType = contentType.startsWith('image/') ? contentType : 'image/jpeg';

    return new Response(upstream.body, {
      status: 200,
      headers: {
        'Content-Type': safeContentType,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        ...IMAGE_CORS,
      },
    });
  } catch {
    return jsonRes({ success: false, error: 'Image retrieval failed.' }, 500);
  }
}
