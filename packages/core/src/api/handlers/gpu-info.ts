import type { UnifiedRequest, UnifiedResponse } from '../types.js'
import { successResponse } from '../types.js'
import { getTrainingCapabilities } from '../../training/training-launch.js'

export async function handleGetGpuInfo(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req?.user?.isAuthenticated) return { status: 401, error: 'Authentication required' }
  if (req.user.role !== 'owner') return { status: 403, error: 'Owner role required' }
  try { return successResponse(await getTrainingCapabilities(req.user.username)) }
  catch (error) {
    console.error('[gpu-info] GET error:', error)
    return { status: 500, error: 'Failed to query GPU capabilities' }
  }
}
