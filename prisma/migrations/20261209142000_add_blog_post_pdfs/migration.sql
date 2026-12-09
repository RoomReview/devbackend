CREATE TABLE blog_post_pdfs (
  blog_post_id UUID PRIMARY KEY REFERENCES blog_posts(blog_post_id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content BYTEA NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 20971520)
);
