import { Module } from '@nestjs/common';
import { CommerceModule } from '../commerce/commerce.module';
import { LearningDashboardService } from './application/learning-dashboard.service';
import { LecturerInsightsService } from './application/lecturer-insights.service';
import { LearningReportService } from './application/learning-report.service';
import { LearningReportController } from './presentation/learning-report.controller';
import { ArticleUseCases } from './application/article.usecases';
import { CourseUseCases } from './application/course.usecases';
import { CatalogueCache } from './application/catalogue-cache';
import { EnrollmentUseCases } from './application/enrollment.usecases';
import { ExerciseSolvedConsumer } from './application/exercise-solved.consumer';
import { RoadmapUseCases } from './application/roadmap.usecases';
import { ARTICLE_CONTENT_REPOSITORY, ARTICLE_REPOSITORY } from './domain/port/article.repository';
import { COURSE_REPOSITORY, LESSON_CONTENT_REPOSITORY } from './domain/port/course.repository';
import { ENROLLMENT_REPOSITORY } from './domain/port/enrollment.repository';
import { PrismaEnrollmentRepository } from './infrastructure/prisma-enrollment.repository';
import { ROADMAP_REPOSITORY } from './domain/port/roadmap.repository';
import { EXERCISE_APPROVAL_PORT } from './domain/port/exercise-approval.port';
import { HttpExerciseApprovalClient } from './infrastructure/http-exercise-approval.client';
import { MongoArticleContentRepository } from './infrastructure/mongo-article-content.repository';
import { MongoLessonContentRepository } from './infrastructure/mongo-lesson-content.repository';
import { PrismaArticleRepository } from './infrastructure/prisma-article.repository';
import { PrismaCourseRepository } from './infrastructure/prisma-course.repository';
import { PrismaRoadmapRepository } from './infrastructure/prisma-roadmap.repository';
import { UserActivityController } from './presentation/user-activity.controller';
import { UserActivityUseCases } from './application/user-activity.usecases';
import { ArticleController } from './presentation/article.controller';
import { CourseController } from './presentation/course.controller';
import { RoadmapController } from './presentation/roadmap.controller';

@Module({
  imports: [CommerceModule],
  controllers: [RoadmapController, CourseController, ArticleController, UserActivityController, LearningReportController],
  // Mẫu chứng chỉ gắn vào khoá/lộ trình là một trường của nội dung, ghi qua aggregate (bản sửa chờ duyệt).
  exports: [COURSE_REPOSITORY, ROADMAP_REPOSITORY],
  providers: [
    LearningDashboardService,
    LecturerInsightsService,
    LearningReportService,
    RoadmapUseCases,
    CourseUseCases,
    CatalogueCache,
    ArticleUseCases,
    EnrollmentUseCases,
    UserActivityUseCases,
    ExerciseSolvedConsumer,
    { provide: ROADMAP_REPOSITORY, useClass: PrismaRoadmapRepository },
    { provide: COURSE_REPOSITORY, useClass: PrismaCourseRepository },
    { provide: ENROLLMENT_REPOSITORY, useClass: PrismaEnrollmentRepository },
    { provide: LESSON_CONTENT_REPOSITORY, useClass: MongoLessonContentRepository },
    { provide: ARTICLE_REPOSITORY, useClass: PrismaArticleRepository },
    { provide: ARTICLE_CONTENT_REPOSITORY, useClass: MongoArticleContentRepository },
    { provide: EXERCISE_APPROVAL_PORT, useClass: HttpExerciseApprovalClient },
  ],
})
export class LearningModule {}
