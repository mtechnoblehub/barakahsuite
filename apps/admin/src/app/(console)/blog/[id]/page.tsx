'use client';

import { useParams } from 'next/navigation';
import { BlogEditor } from '@/components/blog/editor';

export default function EditBlogArticlePage() {
  const { id } = useParams<{ id: string }>();
  return <BlogEditor key={id} id={id} />;
}
