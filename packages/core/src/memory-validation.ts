/**
 * Memory Data Validation and Sanitization
 * Prevents corrupted, malformed, or oversized data from entering the system
 */

import type { EpisodicEvent } from './memory.js';

export interface ValidationResult {
  valid: boolean;
  sanitized?: EpisodicEvent;
  warnings: string[];
  errors: string[];
}

export interface ValidationLimits {
  maxContentLength: number;      // Max content string length
  maxResponseLength: number;      // Max response string length
  maxMetadataSize: number;        // Max JSON.stringify(metadata) size
  maxTotalSize: number;           // Max total event JSON size
  maxArrayLength: number;         // Max items in tags/entities arrays
  maxStringLength: number;        // Max length for any individual string field
}

const DEFAULT_LIMITS: ValidationLimits = {
  maxContentLength: 50000,        // 50k chars for content
  maxResponseLength: 50000,       // 50k chars for response
  maxMetadataSize: 100000,        // 100k chars for metadata JSON
  maxTotalSize: 200000,           // 200k chars total
  maxArrayLength: 1000,           // 1000 items in arrays
  maxStringLength: 10000,         // 10k chars for general strings
};

const TRUNCATION_SUFFIX = '... [truncated]';

function truncateStringToLimit(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= TRUNCATION_SUFFIX.length) {
    return value.substring(0, Math.max(0, maxLength));
  }
  return value.substring(0, maxLength - TRUNCATION_SUFFIX.length) + TRUNCATION_SUFFIX;
}

/**
 * Validate and sanitize an episodic event before saving
 */
export function validateEvent(
  event: Partial<EpisodicEvent>,
  limits: Partial<ValidationLimits> = {}
): ValidationResult {
  const actualLimits = { ...DEFAULT_LIMITS, ...limits };
  const warnings: string[] = [];
  const errors: string[] = [];

  // Create a sanitized copy
  const sanitized: EpisodicEvent = {
    id: event.id || '',
    timestamp: event.timestamp || '',
    content: String(event.content || ''),
    type: event.type,
    response: event.response,
    entities: event.entities,
    tags: event.tags,
    importance: event.importance,
    links: event.links,
    userId: event.userId,
    metadata: event.metadata,
  };

  // 1. Check required fields
  if (!sanitized.id || typeof sanitized.id !== 'string') {
    errors.push('Missing or invalid id field');
  }

  if (!sanitized.timestamp || typeof sanitized.timestamp !== 'string') {
    errors.push('Missing or invalid timestamp field');
  }

  if (!sanitized.content || typeof sanitized.content !== 'string') {
    errors.push('Missing or invalid content field');
  }

  // 2. Validate and truncate content
  if (sanitized.content.length > actualLimits.maxContentLength) {
    warnings.push(
      `Content too long (${sanitized.content.length} chars), truncating to ${actualLimits.maxContentLength}`
    );
    sanitized.content = truncateStringToLimit(sanitized.content, actualLimits.maxContentLength);
  }

  // 3. Validate and truncate response
  if (sanitized.response && typeof sanitized.response === 'string') {
    if (sanitized.response.length > actualLimits.maxResponseLength) {
      warnings.push(
        `Response too long (${sanitized.response.length} chars), truncating to ${actualLimits.maxResponseLength}`
      );
      sanitized.response = truncateStringToLimit(sanitized.response, actualLimits.maxResponseLength);
    }
  }

  // 4. Validate arrays (tags, entities)
  if (sanitized.tags && Array.isArray(sanitized.tags)) {
    if (sanitized.tags.length > actualLimits.maxArrayLength) {
      warnings.push(`Tags array too long (${sanitized.tags.length}), truncating to ${actualLimits.maxArrayLength}`);
      sanitized.tags = sanitized.tags.slice(0, actualLimits.maxArrayLength);
    }
    // Sanitize individual tags
    sanitized.tags = sanitized.tags.map((tag: any) => {
      const str = String(tag).substring(0, 100); // Max 100 chars per tag
      return str;
    });
  }

  if (sanitized.entities && Array.isArray(sanitized.entities)) {
    if (sanitized.entities.length > actualLimits.maxArrayLength) {
      warnings.push(
        `Entities array too long (${sanitized.entities.length}), truncating to ${actualLimits.maxArrayLength}`
      );
      sanitized.entities = sanitized.entities.slice(0, actualLimits.maxArrayLength);
    }
    // Sanitize individual entities
    sanitized.entities = sanitized.entities.map((entity: any) => {
      const str = String(entity).substring(0, 100); // Max 100 chars per entity
      return str;
    });
  }

  // 5. Validate metadata size
  if (sanitized.metadata && typeof sanitized.metadata === 'object') {
    try {
      const metadataJson = JSON.stringify(sanitized.metadata);
      if (metadataJson.length > actualLimits.maxMetadataSize) {
        warnings.push(
          `Metadata too large (${metadataJson.length} chars), will be truncated to ${actualLimits.maxMetadataSize}`
        );

        // Truncate large metadata fields
        sanitized.metadata = truncateMetadata(sanitized.metadata, actualLimits.maxMetadataSize);
      }
    } catch (error) {
      errors.push(`Metadata is not JSON-serializable: ${(error as Error).message}`);
      sanitized.metadata = {}; // Remove corrupted metadata
    }
  }

  // 6. Check total event size
  try {
    const totalJson = JSON.stringify(sanitized);
    if (totalJson.length > actualLimits.maxTotalSize) {
      errors.push(
        `Total event size (${totalJson.length} chars) exceeds maximum (${actualLimits.maxTotalSize}). ` +
        'Event should have been truncated earlier but size is still too large.'
      );
    }
  } catch (error) {
    errors.push(`Event is not JSON-serializable: ${(error as Error).message}`);
  }

  // 7. Validate data types
  if (
    sanitized.importance !== undefined &&
    (typeof sanitized.importance !== 'number' || !Number.isFinite(sanitized.importance))
  ) {
    warnings.push(`Invalid importance type (${typeof sanitized.importance}), defaulting to 0.5`);
    sanitized.importance = 0.5;
  }

  // 8. Check for circular references (would cause JSON.stringify to fail)
  try {
    JSON.stringify(sanitized);
  } catch (error) {
    errors.push(`Circular reference detected in event data: ${(error as Error).message}`);
  }

  return {
    valid: errors.length === 0,
    sanitized,
    warnings,
    errors,
  };
}

/**
 * Truncate metadata object so JSON.stringify(result).length <= maxSize,
 * reserving space for _truncated and _truncatedFields markers so repeated
 * validation is strictly idempotent.
 */
function truncateMetadata(metadata: Record<string, any>, maxSize: number): Record<string, any> {
  const truncated: Record<string, any> = {};

  // Priority order for metadata fields
  const priorityFields = [
    'idempotencyKeyHash',
    'role',
    'source',
    'cognitiveMode',
    'usedOperator',
    'conversationId',
    'sessionId',
    'toolName',
    'success',
    'error',
  ];

  const sourceKeys = Object.keys(metadata).filter(
    key => key !== '_truncated' && key !== '_truncatedFields',
  );
  const orderedKeys = [
    ...priorityFields.filter(k => sourceKeys.includes(k)),
    ...sourceKeys.filter(k => !priorityFields.includes(k)),
  ];

  // Reserve exact worst-case JSON overhead for truncation markers so the final
  // serialized metadata never exceeds maxSize (accounting for escaped characters).
  const worstCaseMarkerJson = JSON.stringify({
    _truncated: true,
    _truncatedFields: Math.max(1, sourceKeys.length),
  });
  const markerExtraLength = worstCaseMarkerJson.length - 1; // leading comma + fields without braces

  let currentSize = 2; // "{}" baseline
  let keptCount = 0;
  let omittedCount = 0;

  for (const key of orderedKeys) {
    const value = metadata[key];
    let valueStr: string | undefined;

    try {
      valueStr = JSON.stringify(value);
    } catch {
      omittedCount += 1;
      continue; // Skip non-serializable values
    }
    if (valueStr === undefined) {
      continue; // JSON.stringify omits undefined properties
    }

    const keyStr = JSON.stringify(key);
    const entryDelta = (keptCount === 0 ? 0 : 1) + keyStr.length + 1 + valueStr.length;

    if (currentSize + entryDelta + markerExtraLength > maxSize) {
      omittedCount += 1;
      continue;
    }

    truncated[key] = value;
    currentSize += entryDelta;
    keptCount += 1;
  }

  if (omittedCount > 0 || JSON.stringify(truncated).length > maxSize) {
    const withBoth = { ...truncated, _truncated: true, _truncatedFields: omittedCount };
    if (JSON.stringify(withBoth).length <= maxSize) {
      return withBoth;
    }
    const withFlag = { ...truncated, _truncated: true };
    if (JSON.stringify(withFlag).length <= maxSize) {
      return withFlag;
    }
    const markerOnly = { _truncated: true, _truncatedFields: omittedCount };
    if (JSON.stringify(markerOnly).length <= maxSize) {
      return markerOnly;
    }
    if (JSON.stringify({ _truncated: true }).length <= maxSize) {
      return { _truncated: true };
    }
    return {};
  }

  return truncated;
}
