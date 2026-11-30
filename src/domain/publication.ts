export type PublicationEvidence={
  method:'jsonld'|'open_graph'|'rss';
  sourceUrl:string;
  articleUrl:string;
  field:string;
  value:string;
  publishedAt:string;
  verifiedAt:string;
  sourceId?:string;
};
