import { enum as enum_, object, string, uuid } from 'zod';

const featuredImagePath = string()
  .max(160)
  .regex(
    /^\/api\/v1\/blog\/posts\/featured-images\/[0-9a-f-]{36}\.(?:jpg|png|webp)$/,
  )
  .nullable()
  .optional();

export const BLOG_PDF_MAX_BYTES = 20 * 1024 * 1024;
const blogPdf = object({
  filename: string().trim().max(255).regex(/^[^/\\\x00-\x1f\x7f]+\.pdf$/i, 'Choose a PDF file with a valid filename.'),
  base64: string().min(1).max(Math.ceil(BLOG_PDF_MAX_BYTES / 3) * 4),
}).strict();

const blogPostFields = object({
  title: string().trim().min(1).max(200),
  author: string().trim().min(1).max(120).optional(),
  excerpt: string().trim().max(5000).optional(),
  content: string().trim(),
  featuredImage: featuredImagePath,
}).strict();

export const CreateBlogPostDto = blogPostFields.extend({ pdf: blogPdf.optional() }).refine(
  (post) => Boolean(post.content || post.pdf),
  { path: ['content'], message: 'Add article content or attach a PDF.' },
);
export const UpdateBlogPostDto = blogPostFields.extend({ pdf: blogPdf.nullable().optional() });
export const WordPressBlogPostIdParamsDto = object({ id: string().regex(/^[1-9][0-9]{0,15}$/) }).strict();
export const UpdateWordPressBlogPostDto = blogPostFields.pick({ title: true, excerpt: true, content: true })
  .extend({ content: string().trim().min(1) });

export const UploadBlogFeaturedImageDto = object({
  contentType: enum_(['image/jpeg', 'image/png', 'image/webp']),
  imageBase64: string().min(1).max(7_500_000),
}).strict();

export const BlogPostIdParamsDto = object({ id: uuid() }).strict();
