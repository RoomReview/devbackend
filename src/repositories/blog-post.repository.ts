import { randomUUID } from 'node:crypto';
import prisma from '@/config/database';
import type { Prisma } from '@/generated/prisma/client';
import { ValidationError } from '@/utils/custom-error';

type BlogPdf = { filename: string; content: Buffer };
type BlogPostInput = {
  title: string;
  author: string;
  excerpt: string;
  content: string;
  featuredImage: string | null;
};

const findPdfFilename = async (id: string, db: Pick<typeof prisma, '$queryRaw'> = prisma) => {
  const [pdf] = await db.$queryRaw<Array<{ filename: string }>>`
    SELECT filename FROM blog_post_pdfs WHERE blog_post_id = ${id}::uuid
  `;
  return pdf?.filename ?? null;
};

const savePdf = (tx: Prisma.TransactionClient, id: string, pdf: BlogPdf) => tx.$executeRaw`
  INSERT INTO blog_post_pdfs (blog_post_id, filename, content)
  VALUES (${id}::uuid, ${pdf.filename}, ${pdf.content})
  ON CONFLICT (blog_post_id) DO UPDATE
  SET filename = EXCLUDED.filename, content = EXCLUDED.content
`;

export const blogPostRepository = {
  findPublished: () =>
    prisma.blog_posts.findMany({
      where: { status: 'PUBLISHED' },
      include: { blog_categories: true, blog_tags: true },
      orderBy: [{ published_at: 'desc' }, { created_at: 'desc' }],
    }),

  findPublishedById: (id: string) =>
    prisma.blog_posts.findFirst({
      where: { blog_post_id: id, status: 'PUBLISHED' },
      include: { blog_categories: true, blog_tags: true },
    }),

  findPublishedBySlug: (slug: string) =>
    prisma.blog_posts.findFirst({
      where: { slug, status: 'PUBLISHED' },
      include: { blog_categories: true, blog_tags: true },
    }),

  findById: (id: string) =>
    prisma.blog_posts.findUnique({ where: { blog_post_id: id } }),

  findByIdWithRelations: (id: string) =>
    prisma.blog_posts.findUnique({
      where: { blog_post_id: id },
      include: { blog_categories: true, blog_tags: true },
    }),

  findPdfFilename,

  findPdf: async (id: string, status: 'DRAFT' | 'PUBLISHED') => {
    const [pdf] = await prisma.$queryRaw<Array<{ filename: string; content: Uint8Array }>>`
      SELECT pdf.filename, pdf.content
      FROM blog_post_pdfs AS pdf
      JOIN blog_posts AS post USING (blog_post_id)
      WHERE post.blog_post_id = ${id}::uuid AND post.status::text = ${status}
    `;
    return pdf ?? null;
  },

  createDraft: (post: BlogPostInput, pdf?: BlogPdf) => {
    const id = randomUUID();
    const baseSlug =
      post.title
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 180) || 'blog-post';

    const create = (db: Pick<typeof prisma, 'blog_posts'>) => db.blog_posts.create({
      data: {
        blog_post_id: id,
        title: post.title,
        author: post.author,
        slug: `${baseSlug}-${id.slice(0, 8)}`,
        excerpt: post.excerpt,
        content: post.content,
        featured_image: post.featuredImage,
        status: 'DRAFT',
        created_at: new Date(),
        updated_at: new Date(),
      },
      include: { blog_categories: true, blog_tags: true },
    });
    if (!pdf) return create(prisma);
    return prisma.$transaction(async (tx) => {
      const created = await create(tx);
      await savePdf(tx, id, pdf);
      return created;
    });
  },

  update: (
    id: string,
    post: BlogPostInput,
    pdf?: BlogPdf | null,
  ) => prisma.$transaction(async (tx) => {
    // Updating the article first locks the row until its attachment is saved.
    const updated = await tx.blog_posts.update({
      where: { blog_post_id: id },
      data: {
        title: post.title,
        author: post.author,
        excerpt: post.excerpt,
        content: post.content,
        featured_image: post.featuredImage,
        updated_at: new Date(),
      },
      include: { blog_categories: true, blog_tags: true },
    });
    if (pdf) await savePdf(tx, id, pdf);
    if (pdf === null) await tx.$executeRaw`DELETE FROM blog_post_pdfs WHERE blog_post_id = ${id}::uuid`;
    if (!post.content && !(await findPdfFilename(id, tx))) {
      throw new ValidationError({ message: 'Add article content or attach a PDF.', code: 'VALIDATION_ERROR' });
    }
    return updated;
  }),

  publish: (id: string, publishedAt: Date | null) =>
    prisma.blog_posts.update({
      where: { blog_post_id: id },
      data: {
        status: 'PUBLISHED',
        published_at: publishedAt ?? new Date(),
        updated_at: new Date(),
      },
      include: { blog_categories: true, blog_tags: true },
    }),

  delete: (id: string) =>
    prisma.blog_posts.delete({ where: { blog_post_id: id } }),

  deleteDraft: (id: string) =>
    prisma.blog_posts.deleteMany({
      where: { blog_post_id: id, status: 'DRAFT' },
    }),
};
