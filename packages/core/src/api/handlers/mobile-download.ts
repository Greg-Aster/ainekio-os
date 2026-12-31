/**
 * Mobile App Download API Handler
 *
 * GET mobile app APK file for updates.
 * Returns binary APK data.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { MobileReleaseError, openMobileReleaseApkStream } from '../../system/mobile-release.js';

const MAX_AUDIT_USER_AGENT_LENGTH = 256;

// Dynamic import for audit
let audit: typeof import('../../system/audit.js').audit | null = null;

async function ensureAudit(): Promise<void> {
  if (!audit) {
    const module = await import('../../system/audit.js');
    audit = module.audit;
  }
}

/**
 * GET /api/mobile/download - Download mobile app APK
 */
export async function handleGetMobileDownload(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    await ensureAudit();
    const { release, size, stream } = await openMobileReleaseApkStream(req.query?.version);
    const rawUserAgent = req.headers?.['user-agent'];
    const userAgent = typeof rawUserAgent === 'string'
      ? rawUserAgent.slice(0, MAX_AUDIT_USER_AGENT_LENGTH)
      : undefined;

    // Audit the download
    if (audit) {
      audit({
        event: 'mobile_app_download',
        category: 'system',
        level: 'info',
        actor: 'mobile_client',
        details: {
          version: release.version,
          fileSize: size,
          userAgent,
        },
      });
    }

    return {
      status: 200,
      binaryStream: stream,
      contentType: 'application/vnd.android.package-archive',
      headers: {
        'Content-Disposition': `attachment; filename="metahuman-${release.version}.apk"`,
        'Content-Length': size.toString(),
        'Cache-Control': 'public, max-age=3600',
      },
    };
  } catch (error) {
    console.error('[mobile-download] GET failed:', error);
    if (error instanceof MobileReleaseError) {
      return { status: error.status, error: error.message };
    }
    return {
      status: 500,
      error: 'Internal server error',
    };
  }
}
