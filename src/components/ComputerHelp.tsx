import { Dialog } from "./ui/dialog";
import { Button } from "./ui/button";
import { Icon, type IconName } from "./Icon";
import help from "../shared/computer-help.json" with { type: "json" };

/** How to use the shared desktop by touch. The iOS app shows the same sections, checked by its tests. */
export function ComputerHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog
      open={open}
      className="computer-help max-h-[min(760px,calc(100dvh-32px))] w-[min(520px,calc(100vw-32px))] overflow-hidden rounded-[22px] border border-line bg-raised p-0 text-ink shadow-[0_24px_90px_#14201940] backdrop:bg-[#101a1480] open:flex open:flex-col phone:mt-auto phone:mb-0 phone:max-h-[calc(100dvh-max(24px,env(safe-area-inset-top)))] phone:w-full phone:max-w-none phone:rounded-t-[22px] phone:rounded-b-none phone:border-b-0"
      aria-labelledby="computer-help-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="grid shrink-0 grid-cols-[44px_1fr_44px] items-center gap-2 border-b border-line px-3.5 py-3">
        <Button
          className="icon-button min-h-[44px] min-w-[44px] rounded-full"
          aria-label="Close help"
          onClick={onClose}
        >
          <Icon name="close" />
        </Button>
        <h2
          id="computer-help-title"
          className="col-start-2 m-0 text-center text-[1.0625rem] font-semibold"
        >
          {help.title}
        </h2>
      </header>
      <div className="computer-help-body overflow-y-auto px-[18px] pt-1.5 pb-[max(18px,env(safe-area-inset-bottom))]">
        {help.sections.map((section) => (
          <section key={section.title} aria-label={section.title}>
            <h3 className="mx-1 mt-[18px] mb-2 text-[0.8125rem] font-medium text-muted-text">
              {section.title}
            </h3>
            <ul className="m-0 list-none rounded-2xl border border-line bg-rail p-0">
              {section.items.map((item) => (
                <li
                  key={item.title}
                  className="grid grid-cols-[22px_minmax(0,1fr)] items-start gap-3.5 border-t border-line px-4 py-3.5 first:border-t-0 [&_.icon]:mt-px [&_.icon]:text-muted-text"
                >
                  <Icon name={item.icon as IconName} size={22} />
                  <div>
                    <strong className="block text-[0.9375rem] font-medium">{item.title}</strong>
                    <p className="mt-1 mb-0 text-[0.8125rem] leading-normal text-muted-text">
                      {item.web}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
