/**
 * hooks.ts —— C-API@1 的 TanStack Query 封装。
 */
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { api, isApiError } from './client';
import { useScopedQueryKeys } from './queryKeys';
import type { MaterialsListResponse, SessionInfo } from './types';

/**
 * 取当前会话；Cookie 不存在/过期时自动创建访客会话（R2-AC1、R13-AC3）。
 * 原始凭据始终由服务端 HttpOnly Cookie 持有，前端只拿到 `csrf_token` 用于写请求。
 */
export async function fetchSession(): Promise<SessionInfo> {
  try {
    return await api.getCurrentSession();
  } catch (error) {
    if (isApiError(error, 'SESSION_EXPIRED')) return api.createSession();
    throw error;
  }
}

export function useMaterials(limit?: number): UseQueryResult<MaterialsListResponse> {
  const keys = useScopedQueryKeys();
  return useQuery({
    queryKey: keys.materials(limit),
    queryFn: () => api.listMaterials(limit),
    refetchOnMount: 'always',
  });
}

export function useInfiniteMaterials(
  limit = 24,
): UseInfiniteQueryResult<InfiniteData<MaterialsListResponse>, Error> {
  const keys = useScopedQueryKeys();
  return useInfiniteQuery({
    queryKey: keys.materialsInfinite(limit),
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api.listMaterials(limit, pageParam),
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce((sum, page) => sum + page.items.length, 0);
      if (lastPage.has_more === true) return loaded;
      if (lastPage.has_more === false) return undefined;
      return lastPage.total !== undefined && loaded < lastPage.total ? loaded : undefined;
    },
    refetchOnMount: 'always',
  });
}

export function useDeleteMaterial(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  const keys = useScopedQueryKeys();
  return useMutation({
    mutationFn: (materialId: string) => api.deleteMaterial(materialId),
    onSuccess: async (_data, materialId) => {
      const listQueries = { queryKey: keys.materials().slice(0, -1) };
      const infiniteQueries = { queryKey: keys.materialsInfinite().slice(0, -1) };
      await Promise.all([
        queryClient.cancelQueries(listQueries),
        queryClient.cancelQueries(infiniteQueries),
      ]);
      queryClient.setQueriesData<MaterialsListResponse>(listQueries, (previous) => {
        if (!previous) return previous;
        const removed = previous.items.find((item) => item.material_id === materialId);
        if (!removed) return previous;
        return {
          ...previous,
          items: previous.items.filter((item) => item.material_id !== materialId),
          ...(previous.total !== undefined ? { total: Math.max(0, previous.total - 1) } : {}),
          ...(previous.total_slides !== undefined
            ? { total_slides: Math.max(0, previous.total_slides - Math.max(0, removed.page_count)) }
            : {}),
        };
      });
      queryClient.setQueriesData<InfiniteData<MaterialsListResponse>>(infiniteQueries, (previous) => {
        if (!previous) return previous;
        let removedSlides = 0;
        let removedAny = false;
        const pages = previous.pages.map((page) => {
          const hit = page.items.find((item) => item.material_id === materialId);
          if (hit) {
            removedAny = true;
            removedSlides = Math.max(0, hit.page_count);
          }
          return {
            ...page,
            items: page.items.filter((item) => item.material_id !== materialId),
          };
        });
        if (!removedAny) return previous;
        return {
          ...previous,
          pages: pages.map((page) => ({
            ...page,
            ...(page.total !== undefined ? { total: Math.max(0, page.total - 1) } : {}),
            ...(page.total_slides !== undefined
              ? { total_slides: Math.max(0, page.total_slides - removedSlides) }
              : {}),
          })),
        };
      });
      queryClient.removeQueries({ queryKey: keys.material(materialId) });
      void queryClient.invalidateQueries({ queryKey: keys.materialsRoot() });
    },
  });
}
