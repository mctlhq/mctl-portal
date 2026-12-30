import {
  Entity,
  RELATION_CONSUMES_API,
  RELATION_DEPENDS_ON,
  RELATION_PROVIDES_API,
} from '@backstage/catalog-model';

const hasRelation = (entity: Entity, ...types: string[]) =>
  Boolean(entity.relations?.some(r => types.includes(r.type)));

export const hasApiRelations = (entity: Entity) =>
  hasRelation(entity, RELATION_PROVIDES_API, RELATION_CONSUMES_API);

export const hasDependencies = (entity: Entity) =>
  hasRelation(entity, RELATION_DEPENDS_ON);

export const hasLinks = (entity: Entity) =>
  Boolean(entity.metadata.links?.length);
