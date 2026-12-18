/**
 * Harness-owned typed errors.
 *
 * Adapters ship their own error classes. The harness never imports those
 * classes; it classifies errors by their public markers (see classify.js).
 * These classes exist so harness code can throw the same shapes.
 */

export class HarnessError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

/** The platform cannot perform the operation (declared N/A, not a failure). */
export class CapabilityGapError extends HarnessError {
  constructor(operation, reason, details = {}) {
    super('CAPABILITY_GAP', `${operation} is not supported: ${reason}`, { operation, reason, ...details });
    this.operation = operation;
    this.reason = reason;
    this.expected = true;
  }
}

/** A negative response the benchmark deliberately provoked. */
export class ExpectedNegativeError extends HarnessError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.expected = true;
  }
}

export class ConfigurationError extends HarnessError {
  constructor(message, details = {}) {
    super('CONFIGURATION_ERROR', message, details);
    this.expected = false;
  }
}

export class TransportError extends HarnessError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.expected = false;
    this.retryable = true;
  }
}
