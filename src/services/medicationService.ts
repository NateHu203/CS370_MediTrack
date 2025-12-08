import { supabase } from '../lib/supabase';
import { Medication, InventoryItem, DispensingRecord, User } from '../types/medication';
import { toESTDateString, logDateToUTCNoon } from '../utils/timezone';
import { logger } from '../utils/logger';

const derivePatientInitials = (stored?: string | null, patientId?: string | null): string | undefined => {
  const normalizedStored = stored?.trim();
  if (normalizedStored && normalizedStored.length > 0) {
    return normalizedStored.toUpperCase();
  }
  if (!patientId) return undefined;
  const letterSegments = patientId
    .split(/[\s-]+/)
    .map((segment) => segment.replace(/[^A-Za-z]/g, ''))
    .filter((segment) => segment.length > 0);
  if (letterSegments.length >= 2) {
    return `${letterSegments[0].charAt(0).toUpperCase()}.${letterSegments[1]
      .charAt(0)
      .toUpperCase()}.`;
  }
  if (letterSegments.length === 1) {
    return `${letterSegments[0].charAt(0).toUpperCase()}.`;
  }
  return undefined;
};

export class MedicationService {
  // Medications
  static async getAllMedications(): Promise<Medication[]> {
    console.log('🔍 MedicationService: Starting to fetch medications...');
    console.log('🔗 Supabase URL:', supabase['supabaseUrl']);

    // Add timeout wrapper
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Query timeout after 10 seconds - possible RLS issue')), 10000)
    );

    // First get all medications with timeout
    const queryPromise = supabase
      .from('medications')
      .select('*')
      .eq('is_active', true)
      .order('name');

    console.log('⏳ Waiting for medications query...');
    const { data: medications, error: medError } = await Promise.race([
      queryPromise,
      timeoutPromise
    ]).catch(err => {
      console.error('❌ TIMEOUT ERROR:', err.message);
      console.error('💡 This usually means RLS policies are blocking the query.');
      console.error('💡 Check Supabase dashboard → Database → Policies');
      throw err;
    }) as any;

    if (medError) {
      console.error('❌ MEDICATIONS ERROR:', medError);
      console.error('❌ Error code:', medError.code);
      console.error('❌ Error message:', medError.message);
      console.error('❌ Error details:', medError.details);
      console.error('❌ Error hint:', medError.hint);
      logger.error('Error fetching medications', medError);
      throw new Error(`Failed to fetch medications: ${medError.message}`);
    }

    console.log(`✅ Fetched ${medications?.length || 0} medications`);

    // Then get all inventory (no timeout for now to debug)
    console.log('🔍 Fetching inventory...');
    const { data: inventory, error: invError } = await supabase
      .from('inventory')
      .select('medication_id, qty_units, updated_at, created_at');

    if (invError) {
      logger.error('Error fetching inventory', invError);
      console.warn('⚠️ Inventory fetch failed, continuing without inventory data');
      // Continue without inventory instead of failing completely
    } else {
      console.log(`✅ Fetched ${inventory?.length || 0} inventory items`);
    }

    // Group inventory by medication_id
    const inventoryMap = new Map<string, { quantity: number; lastUpdated?: string }>();
    logger.debug('Total inventory items fetched', { count: inventory?.length });
    inventory?.forEach((inv: any) => {
      const entry = inventoryMap.get(inv.medication_id) || { quantity: 0, lastUpdated: undefined };
      const qty = inv.qty_units || 0;
      entry.quantity += qty;

      const candidateTimestamp = inv.updated_at || inv.created_at;
      if (candidateTimestamp) {
        const currentLatest = entry.lastUpdated ? new Date(entry.lastUpdated).getTime() : 0;
        const candidateTime = new Date(candidateTimestamp).getTime();
        if (candidateTime > currentLatest) {
          entry.lastUpdated = candidateTimestamp;
        }
      }

      inventoryMap.set(inv.medication_id, entry);
    });

    return (
      medications?.map((med: any) => {
        const inventoryStats = inventoryMap.get(med.id);
        const totalStock =
          inventoryStats?.quantity ??
          (typeof med.current_stock === 'number' ? med.current_stock : 0);
        const lastUpdatedSource =
          inventoryStats?.lastUpdated ||
          med.last_updated ||
          med.updated_at ||
          med.created_at ||
          new Date().toISOString();

        const normalizeStringArray = (value: unknown, fallback: string[] = []) => {
          if (Array.isArray(value)) {
            return (value as unknown[])
              .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
              .filter(Boolean);
          }
          if (typeof value === 'string' && value.trim().length > 0) {
            return [value.trim()];
          }
          return fallback;
        };

        const minStock =
          typeof med.min_stock === 'number'
            ? med.min_stock
            : typeof med.low_stock_threshold === 'number'
              ? med.low_stock_threshold
              : 0;
        const maxStock = typeof med.max_stock === 'number' ? med.max_stock : 0;

        return {
          id: med.id,
          name: med.name,
          genericName: med.generic_name || med.name,
          strength: med.strength || '',
          dosageForm: med.dosage_form || 'tablet',
          category: normalizeStringArray(med.category, ['General']),
          currentStock: totalStock,
          minStock,
          maxStock,
          isAvailable: (med.is_available ?? med.is_active ?? true) && totalStock > 0,
          lastUpdated: new Date(lastUpdatedSource),
          alternatives: normalizeStringArray(med.alternatives),
          commonUses: normalizeStringArray(med.common_uses),
          contraindications: normalizeStringArray(med.contraindications),
        };
      }) || []
    );
  }

  // Create a new medication (online only)
  static async createMedication(input: {
    name: string;
    strength: string;
    dosageForm?: string;
    categories?: string[]; // Supabase text[] column
    isActive?: boolean;
  }): Promise<{ id: string }> {
    const { data, error } = await supabase
      .from('medications')
      .insert({
        name: input.name,
        strength: input.strength,
        dosage_form: input.dosageForm || 'tablet',
        category: input.categories && input.categories.length > 0 ? input.categories : null,
        is_active: input.isActive ?? true,
      })
      .select('id')
      .single();

    if (error || !data) {
      logger.error('Error creating medication', error);
      throw new Error(error?.message || 'Failed to create medication');
    }

    return { id: data.id };
  }

  static async getMedicationById(id: string): Promise<Medication | null> {
    const { data, error } = await supabase.from('medications').select('*').eq('id', id).single();

    if (error) {
      logger.error('Error fetching medication', error);
      return null;
    }

    if (!data) return null;

    return {
      id: data.id,
      name: data.name,
      genericName: data.generic_name,
      strength: data.strength,
      dosageForm: data.dosage_form,
      category: Array.isArray(data.category)
        ? (data.category as string[]).map((c) => (c ?? '').trim()).filter(Boolean)
        : data.category
        ? [String(data.category).trim()]
        : ['General'],
      currentStock: data.current_stock,
      minStock: data.min_stock,
      maxStock: data.max_stock,
      isAvailable: data.is_available,
      lastUpdated: new Date(data.last_updated),
      alternatives: data.alternatives || [],
      commonUses: data.common_uses || [],
      contraindications: data.contraindications || [],
    };
  }

  static async updateMedicationStock(medicationId: string, newStock: number): Promise<void> {
    const { error } = await supabase
      .from('medications')
      .update({
        current_stock: newStock,
        is_available: newStock > 0,
        last_updated: new Date().toISOString(),
      })
      .eq('id', medicationId);

    if (error) {
      logger.error('Error updating medication stock', error);
      throw new Error('Failed to update medication stock');
    }
  }

  static async deleteMedication(medicationId: string): Promise<void> {
    // First, delete all inventory items for this medication
    const { error: inventoryError } = await supabase
      .from('inventory')
      .delete()
      .eq('medication_id', medicationId);

    if (inventoryError) {
      logger.error('Error deleting medication inventory', inventoryError);
      throw new Error('Failed to delete medication inventory');
    }

    // Then, soft delete the medication by setting is_active to false
    // We don't hard delete to preserve dispensing log history
    const { error: medicationError } = await supabase
      .from('medications')
      .update({ is_active: false })
      .eq('id', medicationId);

    if (medicationError) {
      logger.error('Error deleting medication', medicationError);
      throw new Error('Failed to delete medication');
    }
  }

  // Inventory
  static async getInventoryByMedicationId(medicationId: string): Promise<InventoryItem[]> {
    const { data, error } = await supabase
      .from('inventory')
      .select('*')
      .eq('medication_id', medicationId)
      .order('expiration_date');

    if (error) {
      logger.error('Error fetching inventory', error);
      throw new Error('Failed to fetch inventory');
    }

    return (
      data?.map((item: any) => ({
        id: item.id,
        medicationId: item.medication_id,
        lotNumber: item.lot_number,
        expirationDate: new Date(item.expiration_date),
        quantity: item.qty_units,
        isExpired: new Date(item.expiration_date) < new Date(),
      })) || []
    );
  }

  static async getAllInventory(): Promise<InventoryItem[]> {
    console.log('🔍 MedicationService: Starting to fetch all inventory...');
    
    // Remove timeout temporarily to debug
    const { data, error } = await supabase
      .from('inventory')
      .select('*')
      .order('expiration_date');

    if (error) {
      logger.error('Error fetching all inventory', error);
      throw new Error('Failed to fetch inventory');
    }
    
    console.log(`✅ Fetched ${data?.length || 0} total inventory items`);

    return (
      data?.map((item: any) => ({
        id: item.id,
        medicationId: item.medication_id,
        lotNumber: item.lot_number,
        expirationDate: new Date(item.expiration_date),
        quantity: item.qty_units,
        isExpired: new Date(item.expiration_date) < new Date(),
      })) || []
    );
  }

  static async createInventoryItem(
    item: Omit<InventoryItem, 'id' | 'isExpired'>,
  ): Promise<InventoryItem> {
    const { data, error } = await supabase
      .from('inventory')
      .insert({
        medication_id: item.medicationId,
        lot_number: item.lotNumber,
        expiration_date: item.expirationDate.toISOString().split('T')[0],
        qty_units: item.quantity,
        low_stock_threshold: 10,
      })
      .select()
      .single();

    if (error) {
      logger.error('Error creating inventory item', error);
      throw new Error('Failed to create inventory item');
    }

    return {
      id: data.id,
      medicationId: data.medication_id,
      lotNumber: data.lot_number,
      expirationDate: new Date(data.expiration_date),
      quantity: data.qty_units,
      isExpired: new Date(data.expiration_date) < new Date(),
    };
  }

  static async updateInventoryItem(
    id: string,
    updates: Partial<Pick<InventoryItem, 'quantity' | 'lotNumber' | 'expirationDate'>>,
  ): Promise<InventoryItem> {
    const updateData: any = {};

    if (updates.quantity !== undefined) updateData.qty_units = updates.quantity;
    if (updates.lotNumber !== undefined) updateData.lot_number = updates.lotNumber;
    if (updates.expirationDate !== undefined)
      updateData.expiration_date = updates.expirationDate.toISOString().split('T')[0];

    const { data, error } = await supabase
      .from('inventory')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      logger.error('Error updating inventory item', error);
      throw new Error('Failed to update inventory item');
    }

    logger.info('Inventory item updated successfully', { id, updates });

    return {
      id: data.id,
      medicationId: data.medication_id,
      lotNumber: data.lot_number,
      expirationDate: new Date(data.expiration_date),
      quantity: data.qty_units,
      isExpired: new Date(data.expiration_date) < new Date(),
    };
  }

  static async deleteInventoryItem(id: string): Promise<void> {
    const { error } = await supabase.from('inventory').delete().eq('id', id);

    if (error) {
      logger.error('Error deleting inventory item', error);
      throw new Error('Failed to delete inventory item');
    }
  }

  static async reduceInventoryStock(medicationId: string, amount: number): Promise<void> {
    if (amount <= 0) return;

    const lots = await MedicationService.getInventoryByMedicationId(medicationId);
    if (!lots || lots.length === 0) {
      throw new Error('No inventory lots available for this medication.');
    }

    let remaining = amount;
    for (const lot of lots) {
      if (remaining <= 0) break;
      if (lot.quantity <= 0) continue;

      const deduction = Math.min(remaining, lot.quantity);
      await MedicationService.updateInventoryItem(lot.id, { quantity: lot.quantity - deduction });
      remaining -= deduction;
    }

    if (remaining > 0) {
      throw new Error(
        'Unable to remove the requested quantity because stock is outdated. Refresh and try again.',
      );
    }
  }

  // Dispensing Records
  static async getAllDispensingRecords(): Promise<DispensingRecord[]> {
    console.log('🔍 MedicationService: Starting to fetch dispensing records...');
    
    // Remove timeout temporarily to debug
    const { data, error } = await supabase
      .from('dispensing_logs')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      logger.error('Error fetching dispensing records', error);
      throw new Error('Failed to fetch dispensing records');
    }
    
    console.log(`✅ Fetched ${data?.length || 0} dispensing records`);

    return (
      data?.map((record: any) => {
        const dispensedAt = record.log_date
          ? logDateToUTCNoon(record.log_date)
          : record.created_at
            ? new Date(record.created_at)
            : new Date();
        return {
          id: record.id,
          medicationId: record.medication_id || record.medication_name || '',
          medicationName: record.medication_name,
          patientId: record.patient_id || '',
          patientInitials: derivePatientInitials(record.patient_initials, record.patient_id),
          
    

          quantity: (() => {
            const raw = record.amount_dispensed;
            const s = raw === null || raw === undefined ? '' : String(raw);
            const digits = s.replace(/\D/g, '');
            const n = parseInt(digits, 10);
            return Number.isFinite(n) && n >= 0 ? n : 1;
          })(),
          dose: record.dose_instructions || '',
          lotNumber: record.lot_number || '',
          expirationDate: record.expiration_date
            ? new Date(record.expiration_date + 'T00:00:00')
            : undefined,
          dispensedBy: record.entered_by || 'System',
          physicianName: record.physician_name || '',
          studentName: record.student_name || undefined,
          clinicSite: record.clinic_site || undefined,
          // Anchor at UTC noon to ensure EST display matches calendar date; fallback to created_at if needed
          dispensedAt,
          indication: record.dose_instructions || '',
          notes: record.notes || undefined,
        };
      }) || []
    );
  }

  static async updateDispensingRecord(
    id: string,
    updates: Partial<Omit<DispensingRecord, 'id'>>,
  ): Promise<DispensingRecord> {
       const { data: oldData } = await supabase
     .from('dispensing_logs')
     .select('amount_dispensed, lot_number, medication_id')
     .eq('id', id)
     .single();


   let oldQty = 0;
   if (oldData?.amount_dispensed) {
     oldQty = parseInt(String(oldData.amount_dispensed).replace(/\D/g, ''), 10) || 0;
   }
   const oldLotNumber: string | null = oldData?.lot_number ?? null; // NEW
  const medicationId: string | null = oldData?.medication_id ?? null; // NEW

  // OPTIONAL BUT NICE: server-side validation that matches your UI (natural numbers only)
  if (updates.quantity !== undefined) { // NEW
    if (!Number.isInteger(updates.quantity) || updates.quantity < 0) {
      throw new Error('Quantity must be a non-negative whole number');
    }
  }
    const updateData: any = {};

    if (updates.patientId !== undefined) updateData.patient_id = updates.patientId;
    if (updates.dose !== undefined) updateData.dose_instructions = updates.dose;
    if (updates.quantity !== undefined) updateData.amount_dispensed = `${updates.quantity} tabs`;
    if (updates.lotNumber !== undefined) updateData.lot_number = updates.lotNumber;
    if (updates.expirationDate !== undefined)
      updateData.expiration_date = updates.expirationDate.toISOString().split('T')[0];
    if (updates.physicianName !== undefined) updateData.physician_name = updates.physicianName;
    if (updates.studentName !== undefined) updateData.student_name = updates.studentName;
  if (updates.clinicSite !== undefined) updateData.clinic_site = updates.clinicSite ?? null;
    if (updates.indication !== undefined) updateData.dose_instructions = updates.indication;
    if (updates.notes !== undefined) updateData.notes = updates.notes;

    // Supabase stores UTC; keep updated_at in UTC
    updateData.updated_at = new Date().toISOString();

      // CHANGED: adjust inventory when quantity and/or lot changes
  if ((updates.quantity !== undefined || updates.lotNumber !== undefined) && oldData && medicationId) {
    const newQty = updates.quantity ?? oldQty;               // use updated qty or fall back to old
    const newLotNumber = updates.lotNumber ?? oldLotNumber;  // use updated lot or fall back to old

    // CASE 1: Lot stayed the same → only adjust by quantity difference
    if (newLotNumber && newLotNumber === oldLotNumber) {
      const qtyDiff = newQty - oldQty;

      if (qtyDiff !== 0) {
        const { data: lot } = await supabase
          .from('inventory')
          .select('id, qty_units')
          .eq('medication_id', medicationId)
          .eq('lot_number', newLotNumber)
          .single();

        if (lot) {
          if (qtyDiff > 0 && qtyDiff > lot.qty_units) {
            throw new Error('Overdraft: Not enough stock in this lot');
          } else if (qtyDiff > 0) {
            // user dispensed MORE → subtract
            await MedicationService.updateInventoryItem(lot.id, {
              quantity: lot.qty_units - qtyDiff,
            });
          } else {
            // user dispensed LESS → return stock
            await MedicationService.updateInventoryItem(lot.id, {
              quantity: lot.qty_units + Math.abs(qtyDiff),
            });
          }
        }
      }
    }
    // CASE 2: Lot changed → refund old lot, debit new lot
    else {
      // 2a) Refund OLD lot
      if (oldLotNumber && oldQty > 0) {
        const { data: oldLot } = await supabase
          .from('inventory')
          .select('id, qty_units')
          .eq('medication_id', medicationId)
          .eq('lot_number', oldLotNumber)
          .single();

        if (oldLot) {
          await MedicationService.updateInventoryItem(oldLot.id, {
            quantity: oldLot.qty_units + oldQty,
          });
        }
      }

      // 2b) Debit NEW lot
      if (newLotNumber && newQty > 0) {
        const { data: newLot } = await supabase
          .from('inventory')
          .select('id, qty_units')
          .eq('medication_id', medicationId)
          .eq('lot_number', newLotNumber)
          .single();

        if (!newLot) {
          throw new Error('New lot not found in inventory');
        }

        if (newQty > newLot.qty_units) {
          throw new Error('Overdraft: Not enough stock in the new lot');
        }

        await MedicationService.updateInventoryItem(newLot.id, {
          quantity: newLot.qty_units - newQty,
        });
      }
    }
  }

    const { data, error } = await supabase
      .from('dispensing_logs')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      logger.error('Error updating dispensing record', error);
      throw new Error('Failed to update dispensing record');
    }

    return {
      id: data.id,
      medicationId: data.medication_id || data.medication_name,
      medicationName: data.medication_name,
      patientId: data.patient_id,
        patientInitials: derivePatientInitials(data.patient_initials, data.patient_id),
      quantity: (() => {
        const raw = data.amount_dispensed;
        const s = raw === null || raw === undefined ? '' : String(raw);
        const digits = s.replace(/\D/g, '');
        const n = parseInt(digits, 10);
        return Number.isFinite(n) && n >= 0 ? n : 1;
      })(),
      dose: data.dose_instructions,
      lotNumber: data.lot_number || '',
      expirationDate: data.expiration_date
        ? new Date(data.expiration_date + 'T00:00:00')
        : undefined,
      dispensedBy: data.entered_by || 'System',
      physicianName: data.physician_name,
      studentName: data.student_name || undefined,
      clinicSite: data.clinic_site || undefined,
      // Anchor at UTC noon; fallback if log_date missing
      dispensedAt: data.log_date
        ? logDateToUTCNoon(data.log_date)
        : data.created_at
          ? new Date(data.created_at)
          : new Date(),
      indication: data.dose_instructions,
      notes: data.notes || undefined,
    };
  }

  static async createDispensingRecord(
    record: Omit<DispensingRecord, 'id'>,
  ): Promise<DispensingRecord> {
    // Get the current user ID from the dispensedBy name (pharmacy staff)
    // This is a temporary solution until we implement proper user session management
    const { data: userData } = await supabase
      .from('users')
      .select('id')
      .ilike('first_name', `%${record.dispensedBy.split(' ')[0]}%`)
      .limit(1)
      .maybeSingle();

    const enteredBy = userData?.id || null;

    const { data, error } = await supabase
      .from('dispensing_logs')
      .insert({
        // Store the EST calendar date for log_date
        log_date: toESTDateString(record.dispensedAt),
        patient_id: record.patientId,
        medication_id: record.medicationId,
        medication_name: record.medicationName,
        dose_instructions: record.dose,
        lot_number: record.lotNumber,
        expiration_date: record.expirationDate
          ? record.expirationDate.toISOString().split('T')[0]
          : null,
        amount_dispensed: `${record.quantity} tabs`,
        physician_name: record.physicianName,
        student_name: record.studentName || null,
        entered_by: enteredBy,
        clinic_site: record.clinicSite || null,
        notes: record.notes || null,
      })
      .select()
      .single();

    if (error) {
      logger.error('Error creating dispensing record', error);
      throw new Error('Failed to create dispensing record');
    }

    return {
      id: data.id,
      medicationId: record.medicationId,
      medicationName: data.medication_name,
      patientId: data.patient_id,
      patientInitials: record.patientInitials || derivePatientInitials(data.patient_initials, data.patient_id),
      quantity: record.quantity,
      dose: data.dose_instructions,
      lotNumber: record.lotNumber || '',
      expirationDate: record.expirationDate,
      dispensedBy: record.dispensedBy,
      physicianName: data.physician_name,
      studentName: data.student_name || undefined,
      clinicSite: data.clinic_site || record.clinicSite || undefined,
      // Anchor at UTC noon; fallback if log_date missing
      dispensedAt: data.log_date
        ? logDateToUTCNoon(data.log_date)
        : data.created_at
          ? new Date(data.created_at)
          : record.dispensedAt,
      indication: record.indication,
      notes: data.notes || undefined,
    };
  }

  /**
   * Faster variant when we already know the authenticated user's id.
   * Skips the name-based lookup in `users` table to reduce latency.
   * Falls back to the slower path if userId not provided.
   */
  static async createDispensingRecordFast(
    record: Omit<DispensingRecord, 'id'>,
    userId?: string,
  ): Promise<DispensingRecord> {
    if (!userId) {
      return this.createDispensingRecord(record);
    }

    const { data, error } = await supabase
      .from('dispensing_logs')
      .insert({
        log_date: toESTDateString(record.dispensedAt),
        patient_id: record.patientId,
        medication_id: record.medicationId,
        medication_name: record.medicationName,
        dose_instructions: record.dose,
        lot_number: record.lotNumber,
        expiration_date: record.expirationDate
          ? record.expirationDate.toISOString().split('T')[0]
          : null,
        amount_dispensed: `${record.quantity} tabs`,
        physician_name: record.physicianName,
        student_name: record.studentName || null,
        entered_by: userId,
        clinic_site: record.clinicSite || null,
        notes: record.notes || null,
      })
      .select()
      .single();

    if (error) {
      logger.error('Error creating dispensing record (fast path)', error);
      throw new Error('Failed to create dispensing record');
    }

    return {
      id: data.id,
      medicationId: record.medicationId,
      medicationName: data.medication_name,
      patientId: data.patient_id,
      patientInitials: record.patientInitials || derivePatientInitials(data.patient_initials, data.patient_id),
      quantity: record.quantity,
      dose: data.dose_instructions,
      lotNumber: record.lotNumber || '',
      expirationDate: record.expirationDate,
      dispensedBy: record.dispensedBy,
      physicianName: data.physician_name,
      studentName: data.student_name || undefined,
      clinicSite: data.clinic_site || record.clinicSite || undefined,
      dispensedAt: data.log_date
        ? logDateToUTCNoon(data.log_date)
        : data.created_at
          ? new Date(data.created_at)
          : record.dispensedAt,
      indication: record.indication,
      notes: data.notes || undefined,
    };
  }

  static async deleteDispensingRecord(id: string): Promise<void> {
    const { error } = await supabase
      .from('dispensing_logs')
      .delete()
      .eq('id', id);

    if (error) {
      logger.error('Error deleting dispensing record', error);
      throw new Error('Failed to delete dispensing record');
    }

    logger.info('Dispensing record deleted successfully', { id });
  }

    static async deleteDispensingRecordWithRefund(id: string): Promise<void> {
    // 1) Fetch old record so we know medication, lot, and quantity
    const { data: rec, error: fetchErr } = await supabase
      .from('dispensing_logs')
      .select('medication_id, lot_number, amount_dispensed')
      .eq('id', id)
      .single();

    if (fetchErr || !rec) {
      throw new Error('Record not found for deletion');
    }

    const oldQty = parseInt(String(rec.amount_dispensed).replace(/\D/g, ''), 10) || 0;

    // 2) Refund stock back to the lot (if we can find it)
    if (rec.lot_number && oldQty > 0) {
      const { data: lot } = await supabase
        .from('inventory')
        .select('id, qty_units')
        .eq('medication_id', rec.medication_id)
        .eq('lot_number', rec.lot_number)
        .maybeSingle();

      if (lot) {
        await MedicationService.updateInventoryItem(lot.id, {
          quantity: lot.qty_units + oldQty,
        });
      }
    }

    // 3) Delete the log row itself
    const { error: delErr } = await supabase
      .from('dispensing_logs')
      .delete()
      .eq('id', id);

    if (delErr) {
      logger.error('Error deleting dispensing record with refund', delErr);
      throw new Error('Failed to delete dispensing record');
    }

    logger.info('Dispensing record deleted with refund', { id });
  }
  // Users
  static async getAllUsers(): Promise<User[]> {
    const { data, error } = await supabase.from('users').select('*').order('first_name');

    if (error) {
      logger.error('Error fetching users', error);
      throw new Error('Failed to fetch users');
    }

    return (
      data?.map((user) => ({
        id: user.id,
        name: `${user.first_name} ${user.last_name}`.trim(),
        role: user.role === 'pharmacy_staff' ? 'pharmacy_staff' : 'provider',
        initials:
          user.first_name?.charAt(0) + user.last_name?.charAt(0) ||
          user.first_name?.substring(0, 2) ||
          'XX',
      })) || []
    );
  }

  // Bulk Import for Inventory
  static async bulkImportInventory(
    items: Array<{
      name: string;
      strength: string;
      quantity: number;
      lotNumber?: string;
      expirationDate?: string;
      dosageForm?: string;
    }>,
    p0: string,
    id: string,
  ): Promise<{ success: number; failed: number; errors: string[] }> {
    const results = {
      success: 0,
      failed: 0,
      errors: [] as string[],
    };

    // Process each item
    for (const item of items) {
      try {
        // 1. Check if medication exists in medications table
        const { data: existingMed, error: searchError } = await supabase
          .from('medications')
          .select('id')
          .eq('name', item.name)
          .eq('strength', item.strength)
          .eq('dosage_form', item.dosageForm || 'tablet')
          .single();

        let medicationId: string;

        if (existingMed) {
          // Medication exists, use existing ID
          medicationId = existingMed.id;
        } else {
          // Medication doesn't exist, create new one
          const { data: newMed, error: createError } = await supabase
            .from('medications')
            .insert({
              name: item.name,
              strength: item.strength,
              dosage_form: item.dosageForm || 'tablet',
              is_active: true,
            })
            .select('id')
            .single();

          if (createError || !newMed) {
            results.failed++;
            results.errors.push(
              `Failed to create medication ${item.name}: ${createError?.message}`,
            );
            continue;
          }

          medicationId = newMed.id;
        }

        // 2. Generate lot number and expiration date if not provided
        const lotNumber =
          item.lotNumber ||
          `BULK-${Date.now()}-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
        const expirationDate =
          item.expirationDate ||
          new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]; // +1 year

        // 3. Create inventory record in inventory
        const { error: inventoryError } = await supabase.from('inventory').insert({
          medication_id: medicationId,
          lot_number: lotNumber,
          expiration_date: expirationDate,
          qty_units: item.quantity,
          low_stock_threshold: 10,
          notes: item.lotNumber
            ? 'Imported from formulary'
            : 'Bulk import - placeholder lot number, please update',
        });

        if (inventoryError) {
          results.failed++;
          results.errors.push(
            `Failed to create inventory for ${item.name}: ${inventoryError.message}`,
          );
        } else {
          results.success++;
        }
      } catch (error) {
        results.failed++;
        results.errors.push(`Error processing ${item.name}: ${error}`);
      }
    }

    return results;
  }
}
