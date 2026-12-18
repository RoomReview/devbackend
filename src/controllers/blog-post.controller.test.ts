import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import type { Request, Response } from 'express';
import config from '@/config';
import { blogPostRepository } from '@/repositories/blog-post.repository';
import {
  createBlogPost,
  getAllBlogPosts,
  getBlogPostById,
  getBlogPostBySlug,
  getDraftBlogPostPdf,
  getPublishedBlogPostPdf,
  getWordPressBlogPostForEditing,
  updateWordPressBlogPost,
} from './blog-post.controller';

const createRequest = (
  query: Record<string, string> = {},
  id = '',
  slug = '',
  body: Record<string, unknown> = {},
) => ({ query, params: { id, slug }, body }) as unknown as Request;

const createResponse = () => {
  const response = {
    statusCode: 0,
    body: undefined as unknown,
    status(statusCode: number) {
      this.statusCode = statusCode;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  return response as typeof response & Response;
};

const jsonResponse = (body: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status: 200, headers });

describe('blog post controller', () => {
  it('loads raw WordPress blocks and saves formatting without changing the slug or publication status', async (context) => {
    const { wordpressUsername, wordpressApplicationPassword } = config;
    context.after(() => { Object.assign(config, { wordpressUsername, wordpressApplicationPassword }); });
    Object.assign(config, { wordpressUsername: 'editor', wordpressApplicationPassword: 'test-credential' });
    const content = '<!-- wp:paragraph --><p><strong>Updated</strong></p><!-- /wp:paragraph -->';
    const post = {
      id: 42, slug: 'area-guide', status: 'publish', date: '2026-12-07T00:00:00',
      title: { rendered: 'Area guide', raw: 'Area guide' },
      excerpt: { rendered: '', raw: '' },
      content: { rendered: '<p><strong>Updated</strong></p>', raw: content },
    };
    let writeRequest: unknown;
    context.mock.method(globalThis, 'fetch', async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(input.toString());
      assert.equal(url.pathname.endsWith('/posts/42'), true);
      assert.equal(url.searchParams.get('context'), 'edit');
      assert.equal(new Headers(init?.headers).has('authorization'), true);
      if (init?.method === 'POST') writeRequest = JSON.parse(String(init.body));
      return jsonResponse(post);
    });

    const editorResponse = createResponse();
    await getWordPressBlogPostForEditing(createRequest({}, '42'), editorResponse);
    assert.equal((editorResponse.body as { data: { content: string } }).data.content, content);

    const saveResponse = createResponse();
    await updateWordPressBlogPost(createRequest({}, '42', '', { title: 'Area guide', excerpt: '', content }), saveResponse);
    assert.deepEqual(writeRequest, { title: 'Area guide', excerpt: '', content });
    assert.equal((saveResponse.body as { data: { slug: string } }).data.slug, 'area-guide');
  });

  it('loads lightweight summaries and batches article metadata for the listing', async (context) => {
    context.mock.method(blogPostRepository, 'findPublished', async () => []);
    const requestedUrls: URL[] = [];
    context.mock.method(
      globalThis,
      'fetch',
      async (input: URL | RequestInfo) => {
        const url = new URL(input.toString());
        requestedUrls.push(url);
        if (url.pathname.endsWith('/posts')) {
          return jsonResponse(
            [
              {
                id: 90001,
                slug: 'fast-blog-article',
                date: '2026-10-12T00:00:00',
                link: 'https://roomreview.co.uk/blog/fast-blog-article',
                title: { rendered: 'A fast article' },
                excerpt: { rendered: '<p>Short summary</p>' },
                author: 10,
                featured_media: 20,
                categories: [30],
                tags: [40],
              },
            ],
            { 'X-WP-Total': '1', 'X-WP-TotalPages': '1' },
          );
        }
        if (url.pathname.endsWith('/media')) {
          return jsonResponse([
            { id: 20, source_url: 'https://roomreview.co.uk/image.jpg' },
          ]);
        }
        if (url.pathname.endsWith('/categories')) {
          return jsonResponse([{ id: 30, name: 'Guides' }]);
        }
        if (url.pathname.endsWith('/tags')) {
          return jsonResponse([{ id: 40, name: 'Renting' }]);
        }
        if (url.pathname.endsWith('/users')) {
          return jsonResponse([{ id: 10, name: 'RoomReview Team' }]);
        }
        throw new Error(`Unexpected WordPress API URL: ${url}`);
      },
    );

    const response = createResponse();
    await getAllBlogPosts(
      createRequest({ page: '1', per_page: '1' }),
      response,
    );

    assert.equal(response.statusCode, 200);
    const body = response.body as {
      data: Array<Record<string, unknown>>;
      pagination: { total: number };
    };
    assert.equal(body.data[0].content, undefined);
    assert.equal(body.data[0].image, 'https://roomreview.co.uk/image.jpg');
    assert.deepEqual(body.data[0].categories, ['Guides']);
    assert.deepEqual(body.data[0].tags, ['Renting']);
    assert.equal(body.data[0].author, 'RoomReview Team');
    assert.equal(body.pagination.total, 1);

    const postsRequest = requestedUrls.find((url) =>
      url.pathname.endsWith('/posts'),
    );
    assert.ok(postsRequest);
    assert.equal(postsRequest.searchParams.has('_embed'), false);
    assert.equal(
      postsRequest.searchParams.get('_fields')?.includes('content'),
      false,
    );
  });

  it('fetches full WordPress content only for a requested article', async (context) => {
    let requestUrl: URL | undefined;
    context.mock.method(
      globalThis,
      'fetch',
      async (input: URL | RequestInfo) => {
        requestUrl = new URL(input.toString());
        return jsonResponse({
          id: 90002,
          slug: 'full-article',
          date: '2026-10-12T00:00:00',
          link: 'https://roomreview.co.uk/blog/full-article',
          title: { rendered: 'Full article' },
          excerpt: { rendered: '<p>Summary</p>' },
          content: { rendered: '<p>Full article content</p>' },
          author: 10,
          featured_media: 20,
          categories: [30],
          tags: [40],
          _embedded: {
            author: [{ name: 'RoomReview Team' }],
            'wp:featuredmedia': [
              { source_url: 'https://roomreview.co.uk/image.jpg' },
            ],
            'wp:term': [
              [{ id: 30, name: 'Guides' }],
              [{ id: 40, name: 'Renting' }],
            ],
          },
        });
      },
    );

    const response = createResponse();
    await getBlogPostById(createRequest({}, '90002'), response);

    assert.equal(response.statusCode, 200);
    assert.equal(
      (response.body as { data: { content: string } }).data.content,
      '<p>Full article content</p>',
    );
    assert.equal(requestUrl?.pathname, '/wp-json/wp/v2/posts/90002');
    assert.equal(requestUrl?.searchParams.get('_embed'), '1');
  });

  it('rejects non-numeric WordPress article IDs', async () => {
    const response = createResponse();

    await getBlogPostById(createRequest({}, 'not-an-id'), response);

    assert.equal(response.statusCode, 400);
  });

  it('fetches a published article by its slug', async (context) => {
    context.mock.method(
      blogPostRepository,
      'findPublishedBySlug',
      async () => null,
    );
    let requestUrl: URL | undefined;
    context.mock.method(
      globalThis,
      'fetch',
      async (input: URL | RequestInfo) => {
        requestUrl = new URL(input.toString());
        return jsonResponse([{
          id: 90003,
          slug: 'slugged-article',
          date: '2026-10-12T00:00:00',
          link: 'https://roomreview.co.uk/blog/slugged-article',
          title: { rendered: 'Slugged article' },
          excerpt: { rendered: '<p>Summary</p>' },
          content: { rendered: '<p>Full article content</p>' },
          author: 10,
          featured_media: 20,
          categories: [30],
          tags: [40],
        }]);
      },
    );

    const response = createResponse();
    await getBlogPostBySlug(createRequest({}, '', 'slugged-article'), response);

    assert.equal(response.statusCode, 200);
    assert.equal((response.body as { data: { slug: string } }).data.slug, 'slugged-article');
    assert.equal(requestUrl?.pathname, '/wp-json/wp/v2/posts');
    assert.equal(requestUrl?.searchParams.get('slug'), 'slugged-article');
  });

  it('serves published RoomReview database posts without contacting WordPress', async (context) => {
    let wordPressRequested = false;
    const now = new Date('2026-11-03T10:00:00.000Z');
    context.mock.method(blogPostRepository, 'findPdfFilename', async () => 'guide.pdf');
    context.mock.method(
      blogPostRepository,
      'findPublishedBySlug',
      async () => ({
        blog_post_id: 'fc3d08b4-6924-4a46-8115-c42e53b7f946',
        title: 'Database article',
        slug: 'database-article-fc3d08b4',
        excerpt: 'A saved article',
        content: 'Article body',
        featured_image: null,
        read_time: null,
        status: 'PUBLISHED' as const,
        category_id: null,
        meta_title: null,
        meta_description: null,
        created_at: now,
        updated_at: now,
        published_at: now,
        blog_categories: null,
        blog_tags: [],
      }),
    );
    context.mock.method(globalThis, 'fetch', async () => {
      wordPressRequested = true;
      throw new Error('WordPress should not be requested');
    });

    const response = createResponse();
    await getBlogPostBySlug(
      createRequest({}, '', 'database-article-fc3d08b4'),
      response,
    );

    assert.equal(response.statusCode, 200);
    assert.equal(wordPressRequested, false);
    assert.equal(
      (response.body as { data: { content: string } }).data.content,
      'Article body',
    );
  });

  it('saves new articles as RoomReview database drafts', async (context) => {
    let savedDraft:
      | { title: string; excerpt: string; content: string }
      | undefined;
    const now = new Date('2026-11-03T10:00:00.000Z');
    context.mock.method(
      blogPostRepository,
      'createDraft',
      async (draft: { title: string; excerpt: string; content: string }) => {
        savedDraft = draft;
        return {
          blog_post_id: 'fc3d08b4-6924-4a46-8115-c42e53b7f946',
          title: draft.title,
          slug: 'database-article-fc3d08b4',
          excerpt: draft.excerpt,
          content: draft.content,
          featured_image: null,
          read_time: null,
          status: 'DRAFT' as const,
          category_id: null,
          meta_title: null,
          meta_description: null,
          created_at: now,
          updated_at: now,
          published_at: null,
          blog_categories: null,
          blog_tags: [],
        };
      },
    );

    const response = createResponse();
    await createBlogPost(
      createRequest({}, '', '', {
        title: 'Database article',
        content: 'Article body',
      }),
      response,
    );

    assert.equal(response.statusCode, 201);
    assert.deepEqual(savedDraft, {
      title: 'Database article',
      author: 'RoomReview Editorial',
      excerpt: 'Article body',
      content: 'Article body',
      featuredImage: null,
    });
    assert.equal(
      (response.body as { data: { id: string } }).data.id,
      'fc3d08b4-6924-4a46-8115-c42e53b7f946',
    );
    assert.equal(
      (response.body as { message: string }).message,
      'Blog post saved as a draft in RoomReview',
    );
  });

  it('downloads the original article PDF and keeps draft attachments out of public downloads', async (context) => {
    const id = 'fc3d08b4-6924-4a46-8115-c42e53b7f946';
    const original = Buffer.from('%PDF-1.7\n% RoomReview test attachment\n%%EOF', 'utf8');
    const lookup = context.mock.method(blogPostRepository, 'findPdf', async (_id: string, status: string) =>
      status === 'DRAFT' ? { filename: 'original-guide.pdf', content: original } : null);
    const headers = new Map<string, string>();
    const response = {
      set(name: string, value: string) { headers.set(name, value); return this; },
      attachment(name: string) { headers.set('filename', name); return this; },
      type(value: string) { headers.set('Content-Type', value); return this; },
      send: context.mock.fn(),
    };
    await assert.rejects(getPublishedBlogPostPdf(createRequest({}, id), response as unknown as Response), {
      message: 'Article PDF not found',
    });
    await getDraftBlogPostPdf(createRequest({}, id), response as unknown as Response);
    assert.deepEqual(lookup.mock.calls.map(({ arguments: args }) => args), [[id, 'PUBLISHED'], [id, 'DRAFT']]);
    assert.equal(headers.get('Cache-Control'), 'no-store');
    assert.equal(headers.get('Content-Type'), 'application/pdf');
    assert.equal(headers.get('filename'), 'original-guide.pdf');
    assert.deepEqual(response.send.mock.calls.map(({ arguments: args }) => args), [[original]]);
  });
});
