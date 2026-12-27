import { AppError } from '@zuilt/errors';

export { NotFoundError } from '@zuilt/errors';

export class MethodNotAllowedError extends AppError {
  constructor(allowed: string) {
    super('METHOD_NOT_ALLOWED', `Use one of: ${allowed}.`);
    this.name = 'MethodNotAllowedError';
  }
}
