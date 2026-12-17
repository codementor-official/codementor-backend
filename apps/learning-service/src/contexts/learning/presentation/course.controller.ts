import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, Roles, requireHumanId } from '@codementor/platform';
import type { AuthenticatedUser } from '@codementor/platform';
import { CourseUseCases } from '../application/course.usecases';
import { EnrollmentUseCases } from '../application/enrollment.usecases';
import { LecturerInsightsService } from '../application/lecturer-insights.service';
import {
  CreateCourseDto,
  CourseCoverUploadUrlDto,
  ListCoursesQueryDto,
  SaveCurriculumDto,
  SaveLessonContentDto,
  UpdateCourseDto,
  VideoUploadUrlDto,
} from './dto/course.dto';
import { ArchiveMineDto, ModerateCourseDto, SubmitDto } from './dto/moderate.dto';
import { EnrollDto, RecordProgressDto } from './dto/enrollment.dto';
import { InsightsQueryDto } from './dto/insights.dto';

@ApiTags('courses')
@ApiBearerAuth('access-token')
@Controller({ path: 'courses', version: '1' })
export class CourseController {
  constructor(
    private readonly courses: CourseUseCases,
    private readonly enrollments: EnrollmentUseCases,
    private readonly insights: LecturerInsightsService,
  ) {}

  @Get()
  @Public()
  @ApiOperation({ summary: 'Danh mục khóa học đã công khai' })
  catalogue(@Query() query: ListCoursesQueryDto) {
    return this.courses.catalogue(query);
  }

  @Get('topics')
  @Public()
  @ApiOperation({ summary: 'Chủ đề đang có khóa học công khai, kèm số lượng' })
  topics() {
    return this.courses.topics();
  }

  @Get('mine')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Khóa học của tôi, mọi trạng thái' })
  mine(@CurrentUser() user: AuthenticatedUser, @Query() query: ListCoursesQueryDto) {
    return this.courses.list({ createdBy: requireHumanId(user) }, query);
  }

  // Trước mọi route `:id`. Hai đoạn đường dẫn nên không đụng `:id/references`, nhưng giữ thói
  // quen đặt route cụ thể lên trên.
  @Get('mine/insights')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Số liệu học viên, bài nộp và doanh thu trên nội dung của chính giảng viên' })
  mineInsights(@CurrentUser() user: AuthenticatedUser, @Query() query: InsightsQueryDto) {
    return this.insights.get(requireHumanId(user), query.days);
  }

  @Get('moderation')
  @Roles('admin')
  @ApiOperation({ summary: 'Hàng chờ duyệt, cũ trước. `?status=` để tìm nội dung đã quyết định' })
  queue(@Query() query: ListCoursesQueryDto) {
    return this.courses.list({ pendingOnly: true }, query);
  }

  @Get('admin')
  @Roles('admin')
  @ApiOperation({
    summary: 'Quản lý khóa học: mọi tác giả, mọi trạng thái trừ nháp, có lọc theo tác giả/ngày',
  })
  manage(@Query() query: ListCoursesQueryDto) {
    return this.courses.list({ adminAll: true }, query);
  }

  @Get('admin/summary')
  @Roles('admin')
  @ApiOperation({ summary: 'Số liệu tổng quan cho trang quản lý khóa học' })
  adminSummary() {
    return this.courses.adminSummary();
  }

  @Get('enrollments/mine')
  @ApiOperation({ summary: 'Khóa học tôi đã ghi danh, mới hoạt động trước' })
  myEnrollments(@CurrentUser() user: AuthenticatedUser) {
    return this.enrollments.myCourses(user);
  }

  @Get('cover-upload-config')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Cấu hình tải ảnh bìa khóa học' })
  coverUploadConfig() {
    return this.courses.coverUploadConfig();
  }

  @Get(':id')
  @ApiOperation({ summary: 'Chi tiết, kèm curriculum đã sắp xếp' })
  detail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    // `?revision=1`: bản làm việc có chỉnh sửa chưa duyệt (studio, hàng chờ duyệt). Chỉ có tác
    // dụng với tác giả/admin; mặc định là bản học viên đang thấy.
    @Query('revision') revision?: string,
  ) {
    return this.courses.get(user, id, { revision: revision === '1' || revision === 'true' });
  }

  @Get(':id/references')
  @ApiOperation({ summary: 'Lấy danh sách lộ trình đang tham chiếu khoá học này' })
  @ApiResponse({ status: 404, description: 'Không tồn tại hoặc không có quyền xem' })
  references(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.courses.getReferences(user, id);
  }

  @Post(':id/enroll')
  @ApiOperation({ summary: 'Ghi danh vào khóa học đã công khai' })
  @ApiResponse({ status: 422, description: 'Khóa học chưa công khai' })
  enroll(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EnrollDto,
  ) {
    return this.enrollments.enroll(user, id, dto.viaRoadmapId ?? null);
  }

  @Delete(':id/enroll')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Bỏ học — tiến độ vẫn giữ, quay lại là học tiếp' })
  unenroll(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.enrollments.drop(user, id);
  }

  @Get(':id/progress')
  @ApiOperation({ summary: 'Tiến độ của tôi: ghi danh + trạng thái từng bài + bài nào đã mở' })
  progress(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.enrollments.courseProgress(user, id);
  }

  // Dưới `:id` cho khớp `:id/lessons/:lessonId/content` — cùng một tài nguyên thì cùng
  // một hình dạng đường dẫn. `:id` không được dùng để tra cứu: use case tự tìm khóa học
  // từ bài, nên một id khóa học sai trong URL không mở được tiến độ của khóa khác.
  @Put(':id/lessons/:lessonId/progress')
  @ApiOperation({ summary: 'Ghi tiến độ một bài học' })
  @ApiResponse({ status: 403, description: 'Chưa ghi danh khóa học chứa bài này' })
  @ApiResponse({ status: 422, description: 'Bài chưa mở theo thứ tự học' })
  recordProgress(
    @CurrentUser() user: AuthenticatedUser,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Body() dto: RecordProgressDto,
  ) {
    return this.enrollments.recordLessonProgress(user, lessonId, dto);
  }

  @Post()
  @Roles('lecturer')
  @ApiOperation({ summary: 'Tạo khóa học, luôn ở draft' })
  create(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateCourseDto) {
    return this.courses.create(user, dto);
  }

  @Patch(':id')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Sửa metadata' })
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCourseDto,
    @Headers('if-match') ifMatch?: string,
  ) {
    return this.courses.update(user, id, dto, ifMatch);
  }

  @Post(':id/cover-upload-url')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Tạo URL tải trực tiếp ảnh bìa khóa học' })
  coverUploadUrl(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CourseCoverUploadUrlDto,
  ) {
    return this.courses.presignCoverImage(user, id, dto);
  }

  @Put(':id/curriculum')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Ghi cả cây chương + bài trong một transaction' })
  @ApiResponse({ status: 422, description: 'Một bài code bị thêm hai lần vào cùng một chương' })
  saveCurriculum(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveCurriculumDto,
    @Headers('if-match') ifMatch?: string,
  ) {
    return this.courses.saveCurriculum(
      user,
      id,
      dto.chapters.map((chapter) => ({
        id: chapter.id,
        title: chapter.title,
        description: chapter.description ?? null,
        isOptional: chapter.isOptional ?? false,
        lessons: chapter.lessons.map((lesson) => ({
          id: lesson.id,
          title: lesson.title,
          type: lesson.type,
          durationMinutes: lesson.durationMinutes ?? null,
          isPreview: lesson.isPreview ?? false,
          isOptional: lesson.isOptional ?? false,
          exerciseId: lesson.exerciseId ?? null,
        })),
      })),
      ifMatch,
    );
  }

  @Get(':id/lessons/:lessonId/content')
  @ApiOperation({ summary: 'Thân bài lý thuyết' })
  lessonContent(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Query('revision') revision?: string,
  ) {
    return this.courses.getLessonContent(user, id, lessonId, { revision: revision === '1' || revision === 'true' });
  }

  @Get('video-upload/config')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Kho video đã cấu hình chưa, và trần dung lượng là bao nhiêu' })
  videoUploadConfig() {
    return this.courses.videoUploadConfig();
  }

  @Post(':id/lessons/:lessonId/video-upload-url')
  @Roles('lecturer')
  @ApiOperation({ summary: 'URL ký sẵn để trình duyệt PUT thẳng video lên kho' })
  @ApiResponse({ status: 422, description: 'Chưa cấu hình kho lưu trữ video' })
  @ApiResponse({ status: 400, description: 'Định dạng không hỗ trợ, hoặc tệp quá lớn' })
  videoUploadUrl(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Body() dto: VideoUploadUrlDto,
  ) {
    return this.courses.presignLessonVideo(user, id, lessonId, dto);
  }

  @Put(':id/lessons/:lessonId/content')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Ghi thân bài lý thuyết xuống MongoDB' })
  saveLessonContent(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Body() dto: SaveLessonContentDto,
    @Headers('if-match') ifMatch?: string,
  ) {
    return this.courses.saveLessonContent(user, id, lessonId, dto, ifMatch);
  }

  @Post(':id/submit')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Gửi duyệt' })
  @ApiResponse({ status: 400, description: 'Gửi duyệt lại mà không kèm ghi chú' })
  submit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SubmitDto,
    @Headers('authorization') authorization: string,
  ) {
    return this.courses.submit(user, id, dto.note ?? null, authorization);
  }

  @Post(':id/moderate')
  @Roles('admin')
  @ApiOperation({ summary: 'Duyệt, từ chối hoặc gỡ khóa học' })
  @ApiResponse({ status: 400, description: 'Từ chối mà không nêu lý do' })
  decide(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ModerateCourseDto,
    @Headers('authorization') authorization: string,
  ) {
    return this.courses.moderate(user, id, dto.decision, dto.reason ?? null, authorization, dto.expectedUpdatedAt, dto.withExercises);
  }

  @Post(':id/discard-revision')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Bỏ bản sửa chưa duyệt, giữ đúng bản đang công khai' })
  @ApiResponse({ status: 422, description: 'Không có bản sửa, hoặc đang chờ duyệt' })
  discardRevision(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.courses.discardRevision(user, id);
  }

  @Post(':id/withdraw')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Hủy gửi duyệt' })
  withdraw(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.courses.withdraw(user, id);
  }

  @Post(':id/request-removal')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Tác giả xin gỡ khóa học đang công khai của mình — admin phải duyệt' })
  @ApiResponse({ status: 400, description: 'Chưa nêu lý do' })
  requestRemoval(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ArchiveMineDto,
  ) {
    return this.courses.requestRemoval(user, id, dto.reason);
  }

  @Post(':id/deny-removal')
  @Roles('admin')
  @ApiOperation({ summary: 'Admin từ chối yêu cầu xin gỡ — khóa học vẫn công khai' })
  denyRemoval(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.courses.denyRemoval(user, id);
  }

  @Post(':id/restore')
  @Roles('lecturer')
  @ApiOperation({ summary: 'Tác giả tự khôi phục khóa học đã gỡ của mình' })
  restoreMine(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.courses.restoreMine(user, id);
  }

  @Delete(':id')
  @Roles('lecturer')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Xoá khóa học chưa công khai' })
  remove(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.courses.remove(user, id);
  }
}
