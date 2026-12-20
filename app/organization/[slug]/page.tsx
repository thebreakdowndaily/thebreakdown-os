import { redirect } from 'next/navigation';
import { bootstrapServices } from '@/lib/bootstrap';

export const revalidate = 3600;

export async function generateStaticParams() {
  const services = bootstrapServices({ publicOnly: true });
  const slugs = await services.entities.getEntitySlugsByType('organization');
  return slugs.map((slug) => ({ slug }));
}

export default async function OrganizationRedirect({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  redirect(`/entity/${slug}`);
}
