import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const email = process.env.RR_QA_EDITOR_EMAIL;
const password = process.env.RR_QA_PASSWORD;
if (!email || !password) {
  process.stderr.write('Set RR_QA_EDITOR_EMAIL and RR_QA_PASSWORD for the local QA editor.\n');
  process.exit(1);
}

process.env.DATABASE_URL = 'postgresql://roomreview_qa:qa_local_only@127.0.0.1:55433/roomreview_qa?schema=public';
const { default: prisma } = await import('../../src/config/database.ts');
const requireFrontend = createRequire(new URL('../../../devfrontend/package.json', import.meta.url));
const mammoth = requireFrontend('mammoth');
const asset = 'RoomReview-Demo-How-to-Read-a-House-From-the-Street';
const api = 'http://localhost:5000/api/v1';
const author = 'RoomReview Editorial';

const call = async (path, options) => {
  const response = await fetch(`${api}${path}`, options);
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return (await response.json()).data;
};

try {
  const localAdmin = await prisma.user.findUnique({ where: { email }, select: { userId: true } });
  const session = await call('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!localAdmin || session.user.userId !== localAdmin.userId) {
    throw new Error('The running API must use the local roomreview_qa fixture database.');
  }
  const headers = {
    Authorization: `Bearer ${session.session.accessToken}`,
    'Content-Type': 'application/json',
  };
  const docx = await readFile(new URL(`${asset}.docx`, import.meta.url));
  const { value: html } = await mammoth.convertToHtml({ buffer: docx });
  const content = html.replace(/^\s*<p>ROOMREVIEW[^<]*<\/p>\s*<h1>[^<]*<\/h1>/i, '');
  const pdfFilename = `${asset}.pdf`;
  const pdf = await readFile(new URL(pdfFilename, import.meta.url));
  const examples = [
    {
      title: 'How to Read a House from the Street',
      excerpt: 'Four details to look for on your next property viewing, from the roofline to the entrance.',
      content,
    },
    {
      title: 'How to Read a House from the Street — PDF guide',
      excerpt: 'The illustrated two-page viewing guide, presented in its original print layout.',
      content: '',
      pdf: { filename: pdfFilename, base64: pdf.toString('base64') },
    },
  ];

  for (const example of examples) {
    const existing = await prisma.blog_posts.findFirst({
      where: { title: example.title, author },
      select: { blog_post_id: true, slug: true, status: true },
      orderBy: { created_at: 'asc' },
    });
    if (existing?.status === 'PUBLISHED') {
      process.stdout.write(`Already published: http://localhost:3000/blog/${existing.slug}\n`);
      continue;
    }
    const draftId = existing?.blog_post_id ?? (await call('/blog/posts', {
      method: 'POST', headers, body: JSON.stringify({ ...example, author }),
    })).id;
    const post = await call(`/blog/posts/${draftId}/publish`, { method: 'PATCH', headers });
    process.stdout.write(`Published: http://localhost:3000/blog/${post.slug}\n`);
  }
} finally {
  await prisma.$disconnect();
}
