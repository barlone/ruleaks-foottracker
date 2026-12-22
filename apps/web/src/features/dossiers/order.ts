import type { Dispatch, SetStateAction } from 'react';

/** Сохранить порядок элементов досье; false — не сохранился (сообщение об ошибке уже показано). */
export type SaveOrder = (orderedIds: string[]) => Promise<boolean>;

/**
 * Порядок после перетаскивания виден сразу, не дожидаясь ответа сервера; не сохранился — возвращается прежний, если
 * за это время не перетащили что-то ещё.
 */
export function showOrder(next: string[], setOrder: Dispatch<SetStateAction<string[] | null>>, save: SaveOrder) {
  setOrder(next);
  void save(next).then((ok) => {
    if (!ok) setOrder((cur) => (cur === next ? null : cur));
  });
}
