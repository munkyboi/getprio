import { Fragment, type ReactNode, type MouseEventHandler } from "react";
import { Link } from "react-router-dom";
import { Breadcrumb, BreadcrumbList, BreadcrumbItem, BreadcrumbLink, BreadcrumbPage, BreadcrumbSeparator } from "./components/ui/breadcrumb";
import { Separator } from "./components/ui/separator";

export function VendorPageHeader({ title, eyebrow, description, breadcrumbs, action, aside, onNavigate }: {
  title: string; eyebrow?: string; description: string; breadcrumbs: { label: string; href?: string }[];
  action?: ReactNode; aside?: ReactNode; onNavigate?: MouseEventHandler<HTMLAnchorElement>;
}) {
  const heading = <>
    {eyebrow ? <p className="vendor-eyebrow">{eyebrow}</p> : null}
    <h1>{title}</h1>
    <p className="vendor-page-description">{description}</p>
  </>;
  return <div className="vendor-page-heading">
    <Breadcrumb aria-label="Page breadcrumb"><BreadcrumbList>
      {breadcrumbs.map((item, index) => <Fragment key={`${index}:${item.label}`}>
        {index > 0 ? <BreadcrumbSeparator /> : null}
        <BreadcrumbItem>{item.href ? <BreadcrumbLink render={<Link to={item.href} onClick={onNavigate} />}>{item.label}</BreadcrumbLink> : <BreadcrumbPage>{item.label}</BreadcrumbPage>}</BreadcrumbItem>
      </Fragment>)}
    </BreadcrumbList></Breadcrumb>
    {action}
    {aside ? (
      <div className="vendor-page-heading-row">
        <div className="vendor-page-heading-copy">{heading}</div>
        <div className="vendor-page-heading-aside">{aside}</div>
      </div>
    ) : heading}
    <Separator className="vendor-page-separator" />
  </div>;
}
