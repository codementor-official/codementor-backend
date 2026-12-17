import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength, MinLength, ValidateIf, IsISO8601 } from 'class-validator';

/**
 * `revert` là đường LÙI cho một quyết định vừa lỡ tay: đưa nội dung trở lại hàng chờ để
 * xem lại, không xoá gì. Xem `Course.moderate`.
 */
export const DECISIONS = [
  'approve',
  'reject',
  'archive',
  'restore',
  'revert',
] as const;

export class ModerateDto {
  @ApiProperty({ enum: DECISIONS })
  @IsIn(DECISIONS)
  decision!: (typeof DECISIONS)[number];

  @ApiPropertyOptional({ nullable: true, description: 'Bắt buộc khi từ chối' })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(2000)
  reason?: string | null;
  @ApiPropertyOptional({ description: '`updatedAt` của bản admin đã xem; khác bản hiện tại thì 409' })
  @IsOptional()
  @IsISO8601()
  expectedUpdatedAt?: string;
}

export class ModerateCourseDto extends ModerateDto {
  @ApiPropertyOptional({
    description: 'Với `archive`/`revert`: gỡ luôn bài code chỉ khóa này dùng (`references.exercises`)',
  })
  @IsOptional()
  @IsBoolean()
  withExercises?: boolean;
}

/** Tác giả tự gỡ nội dung đang công khai của mình — lý do bắt buộc, admin đọc được vì sao. */
export class ArchiveMineDto {
  @ApiProperty({ description: 'Vì sao gỡ nội dung đang công khai — admin sẽ đọc được câu này' })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  reason!: string;
}

/**
 * Ghi chú tác giả gửi kèm khi bấm gửi duyệt.
 *
 * Tuỳ chọn ở tầng HTTP, BẮT BUỘC ở tầng domain khi đây là lần gửi LẠI — luật "gửi lại thì
 * phải nói đã sửa gì" phụ thuộc vào trạng thái hiện tại của nội dung, thứ mà DTO không
 * nhìn thấy. Xem `Course.requiresSubmitNote`.
 */
export class SubmitDto {
  @ApiPropertyOptional({ description: 'Bắt buộc khi gửi duyệt lại' })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}
