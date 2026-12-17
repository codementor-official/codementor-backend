import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BusinessRuleViolation } from '@codementor/kernel';
import type { ExerciseApprovalPort } from '../domain/port/exercise-approval.port';

@Injectable()
export class HttpExerciseApprovalClient implements ExerciseApprovalPort {
  private readonly baseUrl: string;

  constructor(config: ConfigService) {
    this.baseUrl = config.get<string>('EXERCISE_SERVICE_URL', 'http://localhost:3003');
  }

  async approve(exerciseId: string, authorization: string, courseOnly: boolean): Promise<void> {
    await this.call('POST', exerciseId, 'approve-with-course', authorization, { courseOnly });
  }

  async takedown(exerciseId: string, decision: 'archive' | 'revert', reason: string | null, authorization: string): Promise<void> {
    await this.call('POST', exerciseId, 'moderate', authorization, { decision, ...(reason ? { reason } : {}) });
  }

  async check(exerciseId: string, authorization: string): Promise<string | null> {
    const response = await this.call('GET', exerciseId, 'approve-with-course', authorization);
    return ((await response.json()) as { data: { reason: string | null } }).data.reason;
  }

  private async call(method: 'GET' | 'POST', exerciseId: string, action: string, authorization: string, body?: object): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl}/api/v1/exercises/${encodeURIComponent(exerciseId)}/${action}`,
        {
          method,
          headers: { Authorization: authorization, ...(body ? { 'content-type': 'application/json' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(5000),
        },
      );
    } catch {
      throw new ServiceUnavailableException('Không kết nối được exercise-service');
    }
    if (response.ok) return response;
    const failure = (await response.json().catch(() => null)) as
      | { message?: string; error?: { message?: string } }
      | null;
    throw new BusinessRuleViolation(failure?.error?.message ?? failure?.message ?? `HTTP ${response.status}`);
  }
}
