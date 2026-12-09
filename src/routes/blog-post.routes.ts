import { Router } from 'express';
import * as blogPostController from '@controllers/blog-post.controller';
import { authenticate, authorize } from '@/middleware/auth.middleware';
import { auditAdminAction } from '@/middleware/admin-audit.middleware';
import { validateRequest } from '@/middleware/validation.middleware';
import {
  BlogPostIdParamsDto,
  CreateBlogPostDto,
  UpdateBlogPostDto,
  UploadBlogFeaturedImageDto,
  UpdateWordPressBlogPostDto,
  WordPressBlogPostIdParamsDto,
} from '@/dto/blog-post.dto';

const router = Router();

router.get(
  '/featured-images/:filename',
  blogPostController.getBlogPostFeaturedImage,
);
router.get('/', blogPostController.getAllBlogPosts);
router.get('/preview/:id/pdf', authenticate, authorize('create:blog'),
  validateRequest({ params: BlogPostIdParamsDto }), blogPostController.getDraftBlogPostPdf);
router.get('/:id/pdf', validateRequest({ params: BlogPostIdParamsDto }), blogPostController.getPublishedBlogPostPdf);
router.get(
  '/preview/:id',
  authenticate,
  authorize('create:blog'),
  validateRequest({ params: BlogPostIdParamsDto }),
  blogPostController.getDraftBlogPostPreview,
);
router.get('/slug/:slug', blogPostController.getBlogPostBySlug);
router.get(
  '/wordpress/:id/edit',
  authenticate,
  authorize('manage:blog'),
  validateRequest({ params: WordPressBlogPostIdParamsDto }),
  blogPostController.getWordPressBlogPostForEditing,
);
router.put(
  '/wordpress/:id/edit',
  authenticate,
  authorize('manage:blog'),
  auditAdminAction,
  validateRequest({ params: WordPressBlogPostIdParamsDto, body: UpdateWordPressBlogPostDto }),
  blogPostController.updateWordPressBlogPost,
);
router.get('/:id', blogPostController.getBlogPostById);
router.post(
  '/featured-images',
  authenticate,
  authorize('create:blog'),
  auditAdminAction,
  validateRequest({ body: UploadBlogFeaturedImageDto }),
  blogPostController.uploadBlogPostFeaturedImage,
);
router.post(
  '/',
  authenticate,
  authorize('create:blog'),
  auditAdminAction,
  validateRequest({ body: CreateBlogPostDto }),
  blogPostController.createBlogPost,
);
router.put(
  '/:id',
  authenticate,
  authorize('manage:blog'),
  auditAdminAction,
  validateRequest({
    params: BlogPostIdParamsDto,
    body: UpdateBlogPostDto,
  }),
  blogPostController.updateBlogPost,
);
router.delete(
  '/:id',
  authenticate,
  authorize('manage:blog'),
  auditAdminAction,
  validateRequest({ params: BlogPostIdParamsDto }),
  blogPostController.deleteBlogPost,
);
router.patch(
  '/:id/publish',
  authenticate,
  authorize('publish:blog'),
  auditAdminAction,
  validateRequest({ params: BlogPostIdParamsDto }),
  blogPostController.publishBlogPost,
);
router.delete(
  '/drafts/:id',
  authenticate,
  authorize('create:blog'),
  auditAdminAction,
  validateRequest({ params: BlogPostIdParamsDto }),
  blogPostController.cancelBlogPostDraft,
);

export default router;
