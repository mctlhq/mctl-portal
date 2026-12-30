import { Entity } from '@backstage/catalog-model';
import { hasApiRelations, hasDependencies, hasLinks } from './entityContent';

const entity = (extra: Partial<Entity> = {}): Entity => ({
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'Component',
  metadata: { name: 'a' },
  ...extra,
});
const related = (type: string) =>
  entity({ relations: [{ type, targetRef: 'api:default/x' }] });

it('shows nothing for an entity without data', () => {
  const owned = related('ownedBy');
  expect([hasApiRelations, hasDependencies, hasLinks].map(f => f(owned))).toEqual(
    [false, false, false],
  );
  expect(hasLinks(entity({ metadata: { name: 'a', links: [] } }))).toBe(false);
});

it('shows each section when there is something in it', () => {
  expect(hasApiRelations(related('providesApi'))).toBe(true);
  expect(hasApiRelations(related('consumesApi'))).toBe(true);
  expect(hasDependencies(related('dependsOn'))).toBe(true);
  expect(
    hasLinks(entity({ metadata: { name: 'a', links: [{ url: 'https://x' }] } })),
  ).toBe(true);
});
